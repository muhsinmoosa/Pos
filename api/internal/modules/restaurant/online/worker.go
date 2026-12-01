package online

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"
)

const (
	maxAttempts = 8
	// lease: a claimed job is not picked up again for this long (the API instance running it may have died).
	lease = 5 * time.Minute
)

// backoff after the nth failed attempt: 10 s, 20 s, 40 s, ... up to 15 min.
func backoff(attempt int) time.Duration {
	d := 10 * time.Second << max(attempt-1, 0)
	if d > 15*time.Minute || d <= 0 {
		d = 15 * time.Minute
	}
	return d
}

// Worker sends queued provider calls and periodically syncs online availability with store stock.
type Worker struct {
	svc            *Service
	JobInterval    time.Duration
	StockInterval  time.Duration
	BatchSize      int
	lastReconciled time.Time
}

func NewWorker(svc *Service) *Worker {
	return &Worker{svc: svc, JobInterval: 2 * time.Second, StockInterval: 30 * time.Second, BatchSize: 20}
}

// Run works until ctx ends.
func (w *Worker) Run(ctx context.Context) {
	t := time.NewTicker(w.JobInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			w.Tick(ctx)
		}
	}
}

// Tick runs due jobs, and the stock sync when it is due.
func (w *Worker) Tick(ctx context.Context) {
	if time.Since(w.lastReconciled) >= w.StockInterval {
		w.lastReconciled = time.Now()
		if err := w.svc.ReconcileAll(ctx); err != nil && ctx.Err() == nil {
			slog.Error("online stock sync", "err", err)
		}
	}
	if _, err := w.RunJobs(ctx); err != nil && ctx.Err() == nil {
		slog.Error("online channel jobs", "err", err)
	}
}

type claimed struct {
	id       int64
	connID   string
	kind     string
	payload  []byte
	attempts int
}

// jobGroup: calls that must reach a provider in order. Menu and stock calls go in order with each other, order
// status calls with each other; a delayed menu push never holds up an order.
func jobGroup(t string) string {
	return "(CASE WHEN " + t + ".kind IN ('menu', 'stock') THEN 'catalog' ELSE " + t + ".kind END)"
}

// RunJobs claims due jobs (oldest first, one at a time per connection and group so calls stay in order) and runs
// them. It returns how many ran.
func (w *Worker) RunJobs(ctx context.Context) (int, error) {
	s := w.svc
	rows, err := s.pool.Query(ctx, `UPDATE restaurant_channel_jobs SET attempts = attempts + 1, run_after = now() + $2::interval
		WHERE id IN (
			SELECT j.id FROM restaurant_channel_jobs j JOIN restaurant_channel_connections c ON c.id = j.connection_id AND c.enabled
			WHERE j.done_at IS NULL AND NOT j.failed AND j.run_after <= now()
			  AND NOT EXISTS (SELECT 1 FROM restaurant_channel_jobs o WHERE o.connection_id = j.connection_id AND o.id < j.id
			                  AND o.done_at IS NULL AND NOT o.failed AND `+jobGroup("o")+` = `+jobGroup("j")+`)
			ORDER BY j.id LIMIT $1 FOR UPDATE OF j SKIP LOCKED)
		RETURNING id, connection_id, kind, payload, attempts`, w.BatchSize, fmt.Sprintf("%d seconds", int(lease.Seconds())))
	if err != nil {
		return 0, err
	}
	var jobs []claimed
	for rows.Next() {
		var j claimed
		if err := rows.Scan(&j.id, &j.connID, &j.kind, &j.payload, &j.attempts); err != nil {
			rows.Close()
			return 0, err
		}
		jobs = append(jobs, j)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	for _, j := range jobs {
		runErr := w.run(ctx, j)
		if ctx.Err() != nil {
			return len(jobs), ctx.Err()
		}
		if err := w.finish(ctx, j, runErr); err != nil {
			return len(jobs), err
		}
	}
	return len(jobs), nil
}

func (w *Worker) run(ctx context.Context, j claimed) error {
	s := w.svc
	c, _, _, err := s.loadConn(ctx, j.connID)
	if err != nil {
		return err
	}
	p, ok := s.providers[c.Provider]
	if !ok {
		return Permanent("provider " + c.Provider + " is not configured on this server")
	}
	callCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	switch j.kind {
	case "menu":
		m, err := s.buildMenu(callCtx, c)
		if err != nil {
			return err
		}
		if err := p.PushMenu(callCtx, c, m); err != nil {
			return err
		}
		return s.menuSent(ctx, c.ID, m)
	case "stock":
		var pl stockPayload
		if err := json.Unmarshal(j.payload, &pl); err != nil {
			return Permanent(err.Error())
		}
		return p.SetStock(callCtx, c, pl.InStock, pl.OutOfStock)
	case "store_status":
		var pl struct {
			Platforms []string `json:"platforms"`
			Open      bool     `json:"open"`
		}
		if err := json.Unmarshal(j.payload, &pl); err != nil {
			return Permanent(err.Error())
		}
		return p.SetStoreOpen(callCtx, c, pl.Platforms, pl.Open)
	case "order_status":
		var pl orderStatusPayload
		if err := json.Unmarshal(j.payload, &pl); err != nil {
			return Permanent(err.Error())
		}
		return p.SetOrderStatus(callCtx, c, pl.ExternalID, pl.Status, pl.Message)
	}
	return Permanent("unknown job kind " + j.kind)
}

func (w *Worker) finish(ctx context.Context, j claimed, runErr error) error {
	s := w.svc
	if runErr == nil {
		_, err := s.pool.Exec(ctx, `UPDATE restaurant_channel_jobs SET done_at = now(), last_error = '' WHERE id = $1`, j.id)
		return err
	}
	failed := errors.Is(runErr, ErrPermanent) || j.attempts >= maxAttempts
	slog.Warn("online channel call failed", "job", j.id, "kind", j.kind, "attempt", j.attempts, "final", failed, "err", runErr)
	msg := runErr.Error()
	if len(msg) > 1000 {
		msg = msg[:1000]
	}
	if _, err := s.pool.Exec(ctx, `UPDATE restaurant_channel_jobs SET failed = $2, last_error = $3, run_after = now() + $4::interval WHERE id = $1`,
		j.id, failed, msg, fmt.Sprintf("%d seconds", int(backoff(j.attempts).Seconds()))); err != nil {
		return err
	}
	if failed && j.kind == "stock" {
		// The provider may not have these changes: resend the whole menu (it carries availability) once the
		// connection works again.
		return s.enqueueMenu(ctx, s.pool, j.connID, 0)
	}
	return nil
}
