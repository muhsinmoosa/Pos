package restaurant

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
)

type Table struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Area   string `json:"area"`
	Seats  int    `json:"seats"`
	Active bool   `json:"active"`
	// QRToken is in the code printed on the table (QR ordering); null until one is made.
	QRToken *string `json:"qrToken"`
}

func (s *Service) Tables(ctx context.Context, userID, storeID string) ([]Table, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, name, area, seats, active, qr_token FROM restaurant_tables WHERE store_id = $1 AND active
		ORDER BY area, length(name), name`, storeID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Table, error) {
		var t Table
		return t, r.Scan(&t.ID, &t.Name, &t.Area, &t.Seats, &t.Active, &t.QRToken)
	})
}

// SaveTable creates (id "") or updates a table; Active false removes it.
func (s *Service) SaveTable(ctx context.Context, userID, storeID, id string, in Table) (Table, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return Table{}, err
	}
	in.Name, in.Area = strings.TrimSpace(in.Name), strings.TrimSpace(in.Area)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 20 || utf8.RuneCountInString(in.Area) > 40 {
		return Table{}, apperr.Invalidf("name", "1–20 characters (area up to 40)")
	}
	if in.Seats == 0 {
		in.Seats = 4
	}
	if in.Seats < 1 || in.Seats > 50 {
		return Table{}, apperr.Invalidf("seats", "1–50")
	}
	var err error
	if id == "" {
		in.Active = true
		err = s.pool.QueryRow(ctx, `INSERT INTO restaurant_tables (store_id, name, area, seats) VALUES ($1, $2, $3, $4) RETURNING id`,
			storeID, in.Name, in.Area, in.Seats).Scan(&in.ID)
	} else {
		if !apperr.IsUUID(id) {
			return Table{}, apperr.ErrNotFound
		}
		in.ID = id
		if !in.Active {
			var busy bool
			if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM restaurant_orders WHERE table_id = $1 AND status IN ('open', 'billed'))`,
				id).Scan(&busy); err != nil {
				return Table{}, err
			}
			if busy {
				return Table{}, apperr.Invalidf("active", "this table has a running order")
			}
		}
		var tag interface{ RowsAffected() int64 }
		tag, err = s.pool.Exec(ctx, `UPDATE restaurant_tables SET name = $3, area = $4, seats = $5, active = $6 WHERE id = $1 AND store_id = $2`,
			id, storeID, in.Name, in.Area, in.Seats, in.Active)
		if err == nil && tag.RowsAffected() == 0 {
			return Table{}, apperr.ErrNotFound
		}
	}
	if _, ok := apperr.UniqueViolation(err); ok {
		return Table{}, &apperr.Conflict{Field: "name", Message: "another table has this name"}
	}
	return in, err
}

// FloorTable is a table with its running order, for the floor plan.
type FloorTable struct {
	Table Table         `json:"table"`
	Order *OrderSummary `json:"order"`
}

type OrderSummary struct {
	ID        string `json:"id"`
	Number    int64  `json:"number"`
	Status    string `json:"status"`
	Covers    int    `json:"covers"`
	Total     int64  `json:"total"`
	Unsent    int    `json:"unsent"`    // lines not sent to the kitchen yet
	ReadyKOTs int    `json:"readyKots"` // tickets ready to serve
	// GuestLines are items guests ordered from the QR code, waiting for a waiter.
	GuestLines int `json:"guestLines"`
	// Checks split off this order that are still unpaid.
	Checks     int       `json:"checks"`
	OpenedAt   time.Time `json:"openedAt"`
	WaiterName string    `json:"waiterName"`
}

func (s *Service) Floor(ctx context.Context, userID, storeID string) ([]FloorTable, error) {
	tables, err := s.Tables(ctx, userID, storeID)
	if err != nil {
		return nil, err
	}
	out := make([]FloorTable, len(tables))
	idx := map[string]int{}
	for i, t := range tables {
		out[i].Table = t
		idx[t.ID] = i
	}
	rows, err := s.pool.Query(ctx, `SELECT o.table_id, o.id, o.number, o.status, o.covers, o.total, o.created_at,
		COALESCE(NULLIF(u.name, ''), u.email, ''),
		(SELECT count(*) FROM restaurant_order_lines l WHERE l.order_id = o.id AND l.kot_id IS NULL AND NOT l.voided AND l.accepted),
		(SELECT count(*) FROM restaurant_kots k WHERE k.order_id = o.id AND k.status = 'ready'),
		(SELECT count(*) FROM restaurant_order_lines l WHERE l.order_id = o.id AND l.guest AND NOT l.accepted AND NOT l.voided),
		(SELECT count(*) FROM restaurant_orders c WHERE c.parent_id = o.id AND c.status IN ('open', 'billed'))
		FROM restaurant_orders o LEFT JOIN users u ON u.id = o.created_by
		WHERE o.store_id = $1 AND o.table_id IS NOT NULL AND o.status IN ('open', 'billed')`, storeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var tableID string
		var o OrderSummary
		if err := rows.Scan(&tableID, &o.ID, &o.Number, &o.Status, &o.Covers, &o.Total, &o.OpenedAt, &o.WaiterName,
			&o.Unsent, &o.ReadyKOTs, &o.GuestLines, &o.Checks); err != nil {
			return nil, err
		}
		if i, ok := idx[tableID]; ok {
			sum := o
			out[i].Order = &sum
		}
	}
	return out, rows.Err()
}

func checkTable(ctx context.Context, tx pgx.Tx, storeID, tableID string) error {
	var ok bool
	err := tx.QueryRow(ctx, `SELECT active FROM restaurant_tables WHERE id = $1 AND store_id = $2`, tableID, storeID).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !ok) {
		return apperr.Invalidf("tableId", "unknown table")
	}
	return err
}
