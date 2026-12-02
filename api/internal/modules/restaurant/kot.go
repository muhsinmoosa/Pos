package restaurant

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// KOT is a kitchen order ticket: the lines of one order sent to one station together.
type KOT struct {
	ID          string    `json:"id"`
	Number      int64     `json:"number"`
	OrderID     string    `json:"orderId"`
	OrderNumber int64     `json:"orderNumber"`
	OrderType   string    `json:"orderType"`
	Channel     string    `json:"channel"`
	TableName   *string   `json:"tableName"`
	Station     string    `json:"station"`
	Course      int       `json:"course"` // 0 = no course
	Status      string    `json:"status"` // new | preparing | ready | served | cancelled
	Lines       []KOTLine `json:"lines"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

type KOTLine struct {
	Name      string     `json:"name"`
	Quantity  float64    `json:"quantity"`
	Note      string     `json:"note"`
	Modifiers []Modifier `json:"modifiers"`
	Parts     []LinePart `json:"parts"` // a combo's dishes
	Seat      int        `json:"seat"`
	Voided    bool       `json:"voided"`
}

// sendKOTs sends an order's unsent lines to the kitchen (only course N when course > 0): one ticket per station
// and course, ingredients deducted per recipe. Guest lines nobody accepted yet stay back. requestID (optional)
// marks the tickets so a retried send changes nothing. Returns how many tickets were made.
func (s *Service) sendKOTs(ctx context.Context, tx pgx.Tx, storeID, orderID, userID string, course int, requestID *string) (int, error) {
	rows, err := tx.Query(ctx, `SELECT DISTINCT station, course FROM restaurant_order_lines WHERE order_id = $1 AND kot_id IS NULL
		AND NOT voided AND accepted AND ($2 = 0 OR course = $2) ORDER BY course, station`, orderID, course)
	if err != nil {
		return 0, err
	}
	type key struct {
		station string
		course  int
	}
	groups, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (key, error) {
		var k key
		return k, r.Scan(&k.station, &k.course)
	})
	if err != nil {
		return 0, err
	}
	var user *string
	if userID != "" {
		user = &userID
	}
	for _, g := range groups {
		number, err := nextNumber(ctx, tx, storeID, "next_kot_no")
		if err != nil {
			return 0, err
		}
		var kotID string
		if err := tx.QueryRow(ctx, `INSERT INTO restaurant_kots (store_id, order_id, number, station, course, request_id, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, storeID, orderID, number, g.station, g.course, requestID, user).Scan(&kotID); err != nil {
			return 0, err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_order_lines SET kot_id = $4 WHERE order_id = $1 AND station = $2 AND course = $3
			AND kot_id IS NULL AND NOT voided AND accepted`, orderID, g.station, g.course, kotID); err != nil {
			return 0, err
		}
		if err := consumeKOT(ctx, tx, storeID, kotID, userID, -1, "kot"); err != nil {
			return 0, err
		}
	}
	return len(groups), nil
}

// KOTInput: Course > 0 fires only that course (starters now, mains later); RequestID is the client's UUID for
// this send, so a retry (offline replay, lost answer) doesn't send twice.
type KOTInput struct {
	Course    int    `json:"course"`
	RequestID string `json:"requestId"`
}

// SendKOT sends the items not yet in the kitchen (or one course of them).
func (s *Service) SendKOT(ctx context.Context, userID, storeID, orderID string, in KOTInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	if in.Course < 0 || in.Course > 9 {
		return Order{}, apperr.Invalidf("course", "0–9")
	}
	var requestID *string
	if in.RequestID != "" {
		if !apperr.IsUUID(in.RequestID) {
			return Order{}, apperr.Invalidf("requestId", "a UUID")
		}
		v := strings.ToLower(in.RequestID)
		requestID = &v
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, typ, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if requestID != nil {
			var done bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM restaurant_kots WHERE order_id = $1 AND request_id = $2)`,
				orderID, *requestID).Scan(&done); err != nil || done {
				return err // sent already
			}
		}
		if status != "open" || typ == "online" {
			return apperr.Invalidf("status", "only open orders send tickets (online orders: accept them)")
		}
		n, err := s.sendKOTs(ctx, tx, storeID, orderID, userID, in.Course, requestID)
		if err == nil && n == 0 {
			return apperr.Invalidf("lines", "nothing new to send")
		}
		return err
	})
	if err != nil {
		return Order{}, err
	}
	s.stockChanged(ctx, storeID)
	return s.order(ctx, s.pool, storeID, orderID)
}

const kotSelect = `SELECT k.id, k.number, o.id, o.number, o.type, o.channel, t.name, k.station, k.course, k.status, k.created_at, k.updated_at
	FROM restaurant_kots k JOIN restaurant_orders o ON o.id = k.order_id LEFT JOIN restaurant_tables t ON t.id = o.table_id`

func scanKOT(row pgx.Row) (KOT, error) {
	var k KOT
	err := row.Scan(&k.ID, &k.Number, &k.OrderID, &k.OrderNumber, &k.OrderType, &k.Channel, &k.TableName, &k.Station, &k.Course, &k.Status,
		&k.CreatedAt, &k.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return k, apperr.ErrNotFound
	}
	return k, err
}

func (s *Service) loadKOTLines(ctx context.Context, list []KOT) error {
	if len(list) == 0 {
		return nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID], ids[i] = i, list[i].ID
		list[i].Lines = []KOTLine{}
	}
	rows, err := s.pool.Query(ctx, `SELECT kot_id, name, quantity_milli, note, modifiers, parts, seat, voided FROM restaurant_order_lines
		WHERE kot_id = ANY($1::uuid[]) ORDER BY kot_id, position`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var kid string
		var l KOTLine
		var m int64
		var mods, parts []byte
		if err := rows.Scan(&kid, &l.Name, &m, &l.Note, &mods, &parts, &l.Seat, &l.Voided); err != nil {
			return err
		}
		l.Quantity = qty.FromMilli(m)
		l.Modifiers, l.Parts = []Modifier{}, []LinePart{}
		_ = json.Unmarshal(mods, &l.Modifiers)
		_ = json.Unmarshal(parts, &l.Parts)
		list[idx[kid]].Lines = append(list[idx[kid]].Lines, l)
	}
	return rows.Err()
}

// KOTs is the kitchen display: tickets of an outlet, oldest first. Status "" = active (new, preparing, ready).
func (s *Service) KOTs(ctx context.Context, userID, storeID, status, station string) ([]KOT, error) {
	if err := s.biz.RequireStore(ctx, userID, CanCook, storeID); err != nil {
		if !errors.Is(err, apperr.ErrForbidden) {
			return nil, err
		}
		// Waiters see tickets too (to know what is ready to serve).
		if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
			return nil, err
		}
	}
	args := []any{storeID}
	where := ` WHERE k.store_id = $1`
	switch status {
	case "":
		where += ` AND k.status IN ('new', 'preparing', 'ready')`
	case "new", "preparing", "ready", "served", "cancelled":
		args = append(args, status)
		where += ` AND k.status = $2`
	default:
		return nil, apperr.Invalidf("status", "new, preparing, ready, served or cancelled")
	}
	if station != "" {
		args = append(args, strings.ToLower(station))
		where += fmt.Sprintf(` AND k.station = $%d`, len(args))
	}
	rows, err := s.pool.Query(ctx, kotSelect+where+` ORDER BY k.created_at LIMIT 200`, args...)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (KOT, error) { return scanKOT(r) })
	if err != nil {
		return nil, err
	}
	return out, s.loadKOTLines(ctx, out)
}

var kotRank = map[string]int{"new": 0, "preparing": 1, "ready": 2, "served": 3}

// SetKOTStatus moves a ticket forward: the kitchen marks preparing and ready, waiters mark served. When every
// ticket of an online order is ready, the platform is told the order is ready for pickup.
func (s *Service) SetKOTStatus(ctx context.Context, userID, storeID, kotID, status string) (KOT, error) {
	if _, ok := kotRank[status]; !ok || status == "new" {
		return KOT{}, apperr.Invalidf("status", "preparing, ready or served")
	}
	need := CanCook
	if status == "served" {
		need = CanTakeOrders
	}
	if err := s.biz.RequireStore(ctx, userID, need, storeID); err != nil {
		return KOT{}, err
	}
	if !apperr.IsUUID(kotID) {
		return KOT{}, apperr.ErrNotFound
	}
	var orderID string
	var online bool
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var current, typ string
		err := tx.QueryRow(ctx, `SELECT k.status, k.order_id, o.type FROM restaurant_kots k JOIN restaurant_orders o ON o.id = k.order_id
			WHERE k.id = $1 AND k.store_id = $2 FOR UPDATE OF k`, kotID, storeID).Scan(&current, &orderID, &typ)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		online = typ == "online"
		if current == status {
			return nil
		}
		if current == "cancelled" || kotRank[status] < kotRank[current] {
			return &apperr.Conflict{Field: "status", Message: fmt.Sprintf("a %s ticket can't become %s", current, status)}
		}
		_, err = tx.Exec(ctx, `UPDATE restaurant_kots SET status = $2, updated_at = now() WHERE id = $1`, kotID, status)
		return err
	})
	if err != nil {
		return KOT{}, err
	}
	if online && (status == "ready" || status == "served") {
		s.onlineKitchenReady(ctx, storeID, orderID)
	}
	k, err := scanKOT(s.pool.QueryRow(ctx, kotSelect+` WHERE k.id = $1`, kotID))
	if err != nil {
		return k, err
	}
	list := []KOT{k}
	err = s.loadKOTLines(ctx, list)
	return list[0], err
}
