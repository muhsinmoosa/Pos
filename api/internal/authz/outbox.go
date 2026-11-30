package authz

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const outboxLockKey = 5_310_100

// Enqueue records tuple changes in the caller's transaction (applied by Outbox after commit).
func Enqueue(ctx context.Context, tx pgx.Tx, writes, deletes []Tuple) error {
	for _, set := range []struct {
		op     string
		tuples []Tuple
	}{{"write", writes}, {"delete", deletes}} {
		for _, t := range set.tuples {
			if _, err := tx.Exec(ctx, `INSERT INTO fga_outbox (op, fga_user, relation, object) VALUES ($1, $2, $3, $4)`,
				set.op, t.User, t.Relation, t.Object); err != nil {
				return err
			}
		}
	}
	return nil
}

// Outbox applies fga_outbox rows to OpenFGA in id order.
type Outbox struct {
	pool *pgxpool.Pool
	w    Writer
	wake chan struct{}
}

func NewOutbox(pool *pgxpool.Pool, w Writer) *Outbox {
	return &Outbox{pool: pool, w: w, wake: make(chan struct{}, 1)}
}

// Flush applies pending rows now. Services call it right after committing, so the caller's next request
// already sees the new permissions. On failure the background loop retries.
func (o *Outbox) Flush(ctx context.Context) {
	for {
		n, err := o.drain(ctx)
		if err != nil {
			slog.Warn("fga outbox: will retry", "err", err)
			o.poke()
			return
		}
		if n == 0 {
			return
		}
	}
}

func (o *Outbox) poke() {
	select {
	case o.wake <- struct{}{}:
	default:
	}
}

// Run retries pending rows until ctx ends.
func (o *Outbox) Run(ctx context.Context) {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-o.wake:
			select { // back off a little after a failure
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
		o.Flush(ctx)
	}
}

// drain applies up to 100 rows; one instance at a time (advisory lock) so the order holds.
func (o *Outbox) drain(ctx context.Context) (int, error) {
	tx, err := o.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	var locked bool
	if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock($1)`, outboxLockKey).Scan(&locked); err != nil {
		return 0, err
	}
	if !locked {
		return 0, nil // another instance is draining
	}
	rows, err := tx.Query(ctx, `SELECT id, op, fga_user, relation, object FROM fga_outbox ORDER BY id LIMIT 100`)
	if err != nil {
		return 0, err
	}
	type row struct {
		id int64
		op string
		t  Tuple
	}
	var pending []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.op, &r.t.User, &r.t.Relation, &r.t.Object); err != nil {
			rows.Close()
			return 0, err
		}
		pending = append(pending, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	done := 0
	var applyErr error
	for _, r := range pending {
		var err error
		if r.op == "write" {
			err = o.w.Apply(ctx, []Tuple{r.t}, nil)
		} else {
			err = o.w.Apply(ctx, nil, []Tuple{r.t})
		}
		if err != nil {
			applyErr = fmt.Errorf("fga %s %v: %w", r.op, r.t, err)
			_, _ = tx.Exec(ctx, `UPDATE fga_outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1`, r.id, err.Error())
			break // keep the order: later rows may depend on this one
		}
		if _, err := tx.Exec(ctx, `DELETE FROM fga_outbox WHERE id = $1`, r.id); err != nil {
			return done, err
		}
		done++
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return done, applyErr
}
