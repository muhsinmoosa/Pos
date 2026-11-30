package channels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

type OrderLine struct {
	ProductID *string `json:"productId"` // null: not one of our products (check the menu mapping)
	Name      string  `json:"name"`
	Quantity  float64 `json:"quantity"`
	UnitPrice int64   `json:"unitPrice"`
	Total     int64   `json:"total"`
	Note      string  `json:"note"`
}

type Rider struct {
	Status string `json:"status"`
	Name   string `json:"name"`
	Phone  string `json:"phone"`
}

type Order struct {
	ID              string      `json:"id"`
	StoreID         string      `json:"storeId"`
	Provider        string      `json:"provider"`
	Platform        string      `json:"platform"`
	ExternalID      string      `json:"externalId"`
	PlatformOrderID string      `json:"platformOrderId"`
	Status          string      `json:"status"`
	CustomerName    string      `json:"customerName"`
	CustomerPhone   string      `json:"customerPhone"`
	CustomerAddress string      `json:"customerAddress"`
	Instructions    string      `json:"instructions"`
	PaymentMethod   string      `json:"paymentMethod"`
	Subtotal        int64       `json:"subtotal"`
	Discount        int64       `json:"discount"`
	Tax             int64       `json:"tax"`
	Charges         int64       `json:"charges"`
	Total           int64       `json:"total"`
	Rider           Rider       `json:"rider"`
	CancelReason    string      `json:"cancelReason"`
	StockDeducted   bool        `json:"stockDeducted"`
	PlacedAt        time.Time   `json:"placedAt"`
	CreatedAt       time.Time   `json:"createdAt"`
	UpdatedAt       time.Time   `json:"updatedAt"`
	Lines           []OrderLine `json:"lines"`
}

const orderSelect = `SELECT o.id, o.store_id, c.provider, o.platform, o.external_id, o.platform_order_id, o.status,
	o.customer_name, o.customer_phone, o.customer_address, o.instructions, o.payment_method,
	o.subtotal, o.discount, o.tax, o.charges, o.total, o.rider_status, o.rider_name, o.rider_phone, o.cancel_reason,
	o.stock_deducted, o.placed_at, o.created_at, o.updated_at
	FROM online_orders o JOIN channel_connections c ON c.id = o.connection_id`

func scanOrder(row pgx.Row) (Order, error) {
	var o Order
	err := row.Scan(&o.ID, &o.StoreID, &o.Provider, &o.Platform, &o.ExternalID, &o.PlatformOrderID, &o.Status,
		&o.CustomerName, &o.CustomerPhone, &o.CustomerAddress, &o.Instructions, &o.PaymentMethod,
		&o.Subtotal, &o.Discount, &o.Tax, &o.Charges, &o.Total, &o.Rider.Status, &o.Rider.Name, &o.Rider.Phone, &o.CancelReason,
		&o.StockDeducted, &o.PlacedAt, &o.CreatedAt, &o.UpdatedAt)
	return o, err
}

func (s *Service) loadLines(ctx context.Context, list []Order) error {
	if len(list) == 0 {
		return nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID], ids[i] = i, list[i].ID
		list[i].Lines = []OrderLine{}
	}
	rows, err := s.pool.Query(ctx, `SELECT order_id, product_id, name, quantity_milli, unit_price, total, note
		FROM online_order_lines WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, position`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var oid string
		var l OrderLine
		var milli int64
		if err := rows.Scan(&oid, &l.ProductID, &l.Name, &milli, &l.UnitPrice, &l.Total, &l.Note); err != nil {
			return err
		}
		l.Quantity = qty.FromMilli(milli)
		list[idx[oid]].Lines = append(list[idx[oid]].Lines, l)
	}
	return rows.Err()
}

func (s *Service) order(ctx context.Context, storeID, id string) (Order, error) {
	o, err := scanOrder(s.pool.QueryRow(ctx, orderSelect+` WHERE o.id = $1 AND o.store_id = $2`, id, storeID))
	if errors.Is(err, pgx.ErrNoRows) {
		return o, apperr.ErrNotFound
	}
	if err != nil {
		return o, err
	}
	list := []Order{o}
	err = s.loadLines(ctx, list)
	return list[0], err
}

type OrderQuery struct {
	Status        string // "" (all), "open" (placed, accepted, ready) or one status
	Limit, Offset int
}

var statuses = map[string]bool{StatusPlaced: true, StatusAccepted: true, StatusReady: true, StatusDispatched: true,
	StatusCompleted: true, StatusCancelled: true}

// Orders lists a store's online orders, newest first.
func (s *Service) Orders(ctx context.Context, userID, storeID string, q OrderQuery) ([]Order, int, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return nil, 0, err
	}
	args := []any{storeID}
	where := ` WHERE o.store_id = $1`
	switch {
	case q.Status == "open":
		where += ` AND o.status IN ('placed', 'accepted', 'ready')`
	case statuses[q.Status]:
		args = append(args, q.Status)
		where += ` AND o.status = $2`
	case q.Status != "":
		return nil, 0, apperr.Invalidf("status", "open, or an order status")
	}
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM online_orders o`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, orderSelect+where+fmt.Sprintf(` ORDER BY o.placed_at DESC LIMIT $%d OFFSET $%d`,
		len(args)-1, len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	out := []Order{}
	for rows.Next() {
		o, err := scanOrder(rows)
		if err != nil {
			rows.Close()
			return nil, 0, err
		}
		out = append(out, o)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	return out, total, s.loadLines(ctx, out)
}

func (s *Service) Order(ctx context.Context, userID, storeID, id string) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(id) {
		return Order{}, apperr.ErrNotFound
	}
	return s.order(ctx, storeID, strings.ToLower(id))
}

// next lists the statuses staff may move an order to.
var next = map[string][]string{
	StatusPlaced:     {StatusAccepted, StatusCancelled},
	StatusAccepted:   {StatusReady, StatusCancelled},
	StatusReady:      {StatusDispatched, StatusCompleted, StatusCancelled},
	StatusDispatched: {StatusCompleted},
}

// rank orders statuses for updates from providers: they only move orders forward.
var rank = map[string]int{StatusPlaced: 0, StatusAccepted: 1, StatusReady: 2, StatusDispatched: 3, StatusCompleted: 4}

type StatusInput struct {
	Status string `json:"status"`
	Reason string `json:"reason"` // required to cancel; sent to the platform
}

// SetStatus moves an order on: accept (deducts stock), ready, dispatched, completed, or cancel (with a reason;
// stock comes back if it was deducted). The platform is told through the provider.
func (s *Service) SetStatus(ctx context.Context, userID, storeID, id string, in StatusInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanSell, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(id) {
		return Order{}, apperr.ErrNotFound
	}
	id = strings.ToLower(id)
	in.Reason = strings.TrimSpace(in.Reason)
	if utf8.RuneCountInString(in.Reason) > 200 {
		return Order{}, apperr.Invalidf("reason", "too long")
	}
	if in.Status == StatusCancelled && in.Reason == "" {
		return Order{}, apperr.Invalidf("reason", "say why the order is cancelled (the customer sees it)")
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var connID, current, externalID, businessID string
		var deducted bool
		err := tx.QueryRow(ctx, `SELECT o.connection_id, o.status, o.external_id, o.stock_deducted, c.business_id
			FROM online_orders o JOIN channel_connections c ON c.id = o.connection_id
			WHERE o.id = $1 AND o.store_id = $2 FOR UPDATE OF o`, id, storeID).
			Scan(&connID, &current, &externalID, &deducted, &businessID)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		if in.Status == current {
			return nil // a double tap
		}
		allowed := false
		for _, n := range next[current] {
			allowed = allowed || n == in.Status
		}
		if !allowed {
			return &apperr.Conflict{Field: "status", Message: fmt.Sprintf("a %s order can't become %s", current, in.Status)}
		}
		switch {
		case in.Status == StatusAccepted && !deducted:
			if err := s.moveOrderStock(ctx, tx, id, storeID, businessID, userID, -1); err != nil {
				return err
			}
			deducted = true
		case in.Status == StatusCancelled && deducted:
			if err := s.moveOrderStock(ctx, tx, id, storeID, businessID, userID, 1); err != nil {
				return err
			}
			deducted = false
		}
		if _, err := tx.Exec(ctx, `UPDATE online_orders SET status = $2, stock_deducted = $3,
			cancel_reason = CASE WHEN $2 = 'cancelled' THEN $4 ELSE cancel_reason END,
			accepted_by = CASE WHEN $2 = 'accepted' THEN $5::uuid ELSE accepted_by END, updated_at = now()
			WHERE id = $1`, id, in.Status, deducted, in.Reason, userID); err != nil {
			return err
		}
		return s.enqueue(ctx, tx, connID, "order_status", orderStatusPayload{ExternalID: externalID, Status: in.Status, Message: in.Reason})
	})
	if err != nil {
		return Order{}, err
	}
	if in.Status == StatusAccepted || in.Status == StatusCancelled {
		// Stock changed: mark items sold out (or back in stock) online right away.
		if err := s.ReconcileStore(ctx, storeID); err != nil {
			slog.Warn("online stock sync", "store", storeID, "err", err)
		}
	}
	return s.order(ctx, storeID, id)
}

type orderStatusPayload struct {
	ExternalID string `json:"externalId"`
	Status     string `json:"status"`
	Message    string `json:"message"`
}

// moveOrderStock deducts (sign -1) or returns (+1) an order's products in the store's stock, with movements.
func (s *Service) moveOrderStock(ctx context.Context, tx pgx.Tx, orderID, storeID, businessID, userID string, sign int64) error {
	rows, err := tx.Query(ctx, `SELECT l.product_id, sum(l.quantity_milli) FROM online_order_lines l
		JOIN products p ON p.id = l.product_id AND p.business_id = $2
		WHERE l.order_id = $1 GROUP BY l.product_id ORDER BY l.product_id`, orderID, businessID)
	if err != nil {
		return err
	}
	type move struct {
		product string
		milli   int64
	}
	var moves []move
	for rows.Next() {
		var m move
		if err := rows.Scan(&m.product, &m.milli); err != nil {
			rows.Close()
			return err
		}
		moves = append(moves, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, m := range moves {
		change := sign * m.milli
		if _, err := tx.Exec(ctx, `INSERT INTO inventory (store_id, product_id, business_id, quantity_milli) VALUES ($1, $2, $3, $4)
			ON CONFLICT (store_id, product_id) DO UPDATE SET quantity_milli = inventory.quantity_milli + EXCLUDED.quantity_milli,
			updated_at = now()`, storeID, m.product, businessID, change); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO stock_movements (store_id, product_id, change_milli, reason, online_order_id, user_id)
			VALUES ($1, $2, $3, 'online_order', $4, $5)`, storeID, m.product, change, orderID, userID); err != nil {
			return err
		}
	}
	return nil
}

func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n])
}

// ingest records a new order from a provider. Sending the same order again changes nothing.
func (s *Service) ingest(ctx context.Context, c Conn, e OrderEvent, payload []byte) (string, bool, error) {
	if e.ExternalID == "" || len(e.ExternalID) > 100 {
		return "", false, Permanent("order: missing or long external id")
	}
	if len(e.Lines) == 0 || len(e.Lines) > 200 {
		return "", false, Permanent("order: 1–200 lines")
	}
	platform := strings.ToLower(clip(e.Platform, 40))
	if platform == "" && len(c.Platforms) > 0 {
		platform = c.Platforms[0]
	}
	if e.PlacedAt.IsZero() {
		e.PlacedAt = s.now()
	}
	// Map item refs to our products (they are product IDs when the item came from our menu).
	refs := []string{}
	for _, l := range e.Lines {
		if apperr.IsUUID(l.ItemRef) {
			refs = append(refs, strings.ToLower(l.ItemRef))
		}
	}
	known := map[string]bool{}
	if len(refs) > 0 {
		rows, err := s.pool.Query(ctx, `SELECT id FROM products WHERE business_id = $1 AND id = ANY($2::uuid[])`, c.BusinessID, refs)
		if err != nil {
			return "", false, err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return "", false, err
		}
		for _, id := range ids {
			known[id] = true
		}
	}
	if !json.Valid(payload) {
		payload = []byte("{}")
	}
	var id string
	created := false
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `INSERT INTO online_orders (connection_id, store_id, platform, external_id, platform_order_id, status,
			customer_name, customer_phone, customer_address, instructions, payment_method, subtotal, discount, tax, charges, total,
			placed_at, payload)
			VALUES ($1, $2, $3, $4, $5, 'placed', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
			ON CONFLICT (connection_id, external_id) DO NOTHING RETURNING id`,
			c.ID, c.StoreID, platform, e.ExternalID, clip(e.PlatformOrderID, 100), clip(e.CustomerName, 120), clip(e.CustomerPhone, 40),
			clip(e.CustomerAddress, 500), clip(e.Instructions, 500), clip(e.PaymentMethod, 40), e.Subtotal, e.Discount, e.Tax,
			e.Charges, e.Total, e.PlacedAt, payload).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return tx.QueryRow(ctx, `SELECT id FROM online_orders WHERE connection_id = $1 AND external_id = $2`, c.ID, e.ExternalID).Scan(&id)
		}
		if err != nil {
			return err
		}
		created = true
		for i, l := range e.Lines {
			milli, ok := qty.ToMilli(l.Quantity)
			if !ok || milli <= 0 {
				return Permanent(fmt.Sprintf("order: line %d has quantity %v", i, l.Quantity))
			}
			var pid *string
			if ref := strings.ToLower(l.ItemRef); known[ref] {
				pid = &ref
			}
			name := clip(l.Name, 200)
			if name == "" {
				name = "Item " + l.ItemRef
			}
			if _, err := tx.Exec(ctx, `INSERT INTO online_order_lines (order_id, position, product_id, external_item_id, name,
				quantity_milli, unit_price, total, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
				id, i, pid, clip(l.ItemRef, 100), name, milli, l.UnitPrice, l.Total, clip(l.Note, 500)); err != nil {
				return err
			}
		}
		return nil
	})
	return id, created, err
}

// applyStatus records a status change made on the provider's side. Orders only move forward; a cancellation
// returns deducted stock (logged against the person who accepted the order).
func (s *Service) applyStatus(ctx context.Context, c Conn, e StatusEvent) error {
	if !statuses[e.Status] {
		return nil
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var id, current string
		var deducted bool
		var acceptedBy *string
		err := tx.QueryRow(ctx, `SELECT id, status, stock_deducted, accepted_by FROM online_orders
			WHERE connection_id = $1 AND external_id = $2 FOR UPDATE`, c.ID, e.ExternalID).Scan(&id, &current, &deducted, &acceptedBy)
		if errors.Is(err, pgx.ErrNoRows) {
			slog.Warn("status for an unknown online order", "connection", c.ID, "order", e.ExternalID)
			return nil
		}
		if err != nil {
			return err
		}
		if current == StatusCancelled || current == StatusCompleted || current == e.Status {
			return nil
		}
		if e.Status != StatusCancelled && rank[e.Status] <= rank[current] {
			return nil
		}
		if e.Status == StatusCancelled && deducted && acceptedBy != nil {
			if err := s.moveOrderStock(ctx, tx, id, c.StoreID, c.BusinessID, *acceptedBy, 1); err != nil {
				return err
			}
			deducted = false
		}
		_, err = tx.Exec(ctx, `UPDATE online_orders SET status = $2, stock_deducted = $3,
			cancel_reason = CASE WHEN $2 = 'cancelled' THEN $4 ELSE cancel_reason END, updated_at = now() WHERE id = $1`,
			id, e.Status, deducted, clip(e.Message, 200))
		return err
	})
}

func (s *Service) applyRider(ctx context.Context, c Conn, e RiderEvent) error {
	_, err := s.pool.Exec(ctx, `UPDATE online_orders SET rider_status = $3,
		rider_name = CASE WHEN $4 = '' THEN rider_name ELSE $4 END, rider_phone = CASE WHEN $5 = '' THEN rider_phone ELSE $5 END,
		updated_at = now() WHERE connection_id = $1 AND external_id = $2`,
		c.ID, e.ExternalID, clip(e.Status, 60), clip(e.Name, 120), clip(e.Phone, 40))
	return err
}

// HandleWebhook authenticates a provider notification by the token in its URL and applies it.
func (s *Service) HandleWebhook(ctx context.Context, connID, token string, body []byte) error {
	if !apperr.IsUUID(connID) {
		return apperr.ErrNotFound
	}
	c, enabled, tokenHash, err := s.loadConn(ctx, strings.ToLower(connID))
	switch {
	case errors.Is(err, apperr.ErrNotFound):
		return err
	case err != nil && tokenHash == nil:
		return err
	case !tokenMatches(token, tokenHash) || !enabled:
		return apperr.ErrNotFound // a wrong token looks like an unknown URL
	}
	// A credentials error (err != nil here) doesn't matter: webhooks don't call the provider.
	p, ok := s.providers[c.Provider]
	if !ok {
		return apperr.ErrNotFound
	}
	events, err := p.ParseWebhook(body)
	if err != nil {
		return apperr.Invalidf("body", err.Error())
	}
	for _, e := range events {
		switch {
		case e.Order != nil:
			id, created, err := s.ingest(ctx, c, *e.Order, body)
			if errors.Is(err, ErrPermanent) {
				return apperr.Invalidf("body", err.Error())
			}
			if err != nil {
				return err
			}
			if created {
				slog.Info("online order received", "store", c.StoreID, "order", id, "platform", e.Order.Platform)
			}
		case e.Status != nil:
			if err := s.applyStatus(ctx, c, *e.Status); err != nil {
				return err
			}
		case e.Rider != nil:
			if err := s.applyRider(ctx, c, *e.Rider); err != nil {
				return err
			}
		}
	}
	return nil
}

// Simulate makes a test order from the store's online menu on its sandbox connection.
func (s *Service) Simulate(ctx context.Context, userID, storeID string) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanManageInventory, storeID); err != nil {
		return Order{}, err
	}
	sb, err := s.connByProvider(ctx, storeID, "sandbox")
	if errors.Is(err, apperr.ErrNotFound) {
		return Order{}, apperr.Invalidf("provider", "connect the sandbox provider to simulate orders")
	}
	if err != nil {
		return Order{}, err
	}
	c, _, _, err := s.loadConn(ctx, sb.ID)
	if err != nil {
		return Order{}, err
	}
	m, err := s.buildMenu(ctx, c)
	if err != nil {
		return Order{}, err
	}
	e := OrderEvent{ExternalID: "SIM-" + uuid.NewString()[:8], PlacedAt: s.now(), CustomerName: "Test customer",
		CustomerPhone: "+910000000000", CustomerAddress: "Sandbox order — not a real customer", PaymentMethod: "prepaid"}
	if len(c.Platforms) > 0 {
		e.Platform = c.Platforms[0]
	}
	e.PlatformOrderID = strings.ToUpper(e.Platform) + "-" + e.ExternalID[4:]
	for _, it := range m.Items {
		if !it.InStock {
			continue
		}
		q := float64(len(e.Lines) + 1)
		e.Lines = append(e.Lines, OrderLineEvent{ItemRef: it.Ref, Name: it.Name, Quantity: q, UnitPrice: it.Price, Total: int64(q) * it.Price})
		e.Subtotal += int64(q) * it.Price
		if len(e.Lines) == 2 {
			break
		}
	}
	if len(e.Lines) == 0 {
		return Order{}, apperr.Invalidf("items", "list at least one in-stock product online first")
	}
	e.Total = e.Subtotal
	raw, _ := json.Marshal(Event{Order: &e})
	id, _, err := s.ingest(ctx, c, e, raw)
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, storeID, id)
}
