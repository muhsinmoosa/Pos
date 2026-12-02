package restaurant

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
)

// QR table ordering: each table's code carries a secret token. Guests open /public/restaurant/qr/<token>, see the
// dine-in menu and order; their items join the table's running order (or open one) as guest lines that wait for a
// waiter to accept them before the kitchen sees them. Only outlets that turned QR ordering on take guest orders.

// TableQR is a table's QR token; the code printed on the table links to Path on the API.
type TableQR struct {
	TableID string `json:"tableId"`
	Token   string `json:"token"`
	Path    string `json:"path"` // /public/restaurant/qr/<token>
}

func qrPath(token string) string { return "/public/restaurant/qr/" + token }

// NewTableQR gives a table a new QR token (the old code stops working).
func (s *Service) NewTableQR(ctx context.Context, userID, storeID, tableID string) (TableQR, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return TableQR{}, err
	}
	if !apperr.IsUUID(tableID) {
		return TableQR{}, apperr.ErrNotFound
	}
	b := make([]byte, 18)
	if _, err := rand.Read(b); err != nil {
		return TableQR{}, err
	}
	token := base64.RawURLEncoding.EncodeToString(b)
	tag, err := s.pool.Exec(ctx, `UPDATE restaurant_tables SET qr_token = $3 WHERE id = $1 AND store_id = $2 AND active`, tableID, storeID, token)
	if err != nil {
		return TableQR{}, err
	}
	if tag.RowsAffected() == 0 {
		return TableQR{}, apperr.ErrNotFound
	}
	return TableQR{TableID: strings.ToLower(tableID), Token: token, Path: qrPath(token)}, nil
}

type qrTable struct {
	storeID, tableID, tableName, storeName, currency string
}

// qrLookup finds the table of a token at an outlet that takes QR orders (with the restaurant module on).
func (s *Service) qrLookup(ctx context.Context, token string) (qrTable, error) {
	var t qrTable
	if token == "" || len(token) > 64 {
		return t, apperr.ErrNotFound
	}
	err := s.pool.QueryRow(ctx, `SELECT t.store_id, t.id, t.name, st.name, b.currency FROM restaurant_tables t
		JOIN stores st ON st.id = t.store_id JOIN businesses b ON b.id = st.business_id
		JOIN restaurant_settings rs ON rs.store_id = t.store_id AND rs.qr_ordering
		WHERE t.qr_token = $1 AND t.active
		AND EXISTS (SELECT 1 FROM business_modules m WHERE m.business_id = b.id AND m.module = 'restaurant')`, token).
		Scan(&t.storeID, &t.tableID, &t.tableName, &t.storeName, &t.currency)
	if errors.Is(err, pgx.ErrNoRows) {
		return t, apperr.ErrNotFound
	}
	return t, err
}

// GuestMenuItem is a dish as guests see it.
type GuestMenuItem struct {
	ID          string       `json:"id"`
	Name        string       `json:"name"`
	Description string       `json:"description"`
	Category    string       `json:"category"`
	FoodType    string       `json:"foodType"`
	Price       int64        `json:"price"`
	Variants    []Variant    `json:"variants"`
	AddonGroups []AddonGroup `json:"addonGroups"`
}

type GuestMenu struct {
	Outlet   string          `json:"outlet"`
	Table    string          `json:"table"`
	Currency string          `json:"currency"`
	Items    []GuestMenuItem `json:"items"`
}

// GuestMenu is the dine-in menu available now, for a table's QR code.
func (s *Service) GuestMenu(ctx context.Context, token string) (GuestMenu, error) {
	t, err := s.qrLookup(ctx, token)
	if err != nil {
		return GuestMenu{}, err
	}
	items, err := s.outletMenu(ctx, s.pool, t.storeID, nil)
	if err != nil {
		return GuestMenu{}, err
	}
	names := map[string]string{}
	rows, err := s.pool.Query(ctx, `SELECT c.id, c.name FROM restaurant_categories c JOIN stores st ON st.business_id = c.business_id
		WHERE st.id = $1`, t.storeID)
	if err != nil {
		return GuestMenu{}, err
	}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			rows.Close()
			return GuestMenu{}, err
		}
		names[id] = name
	}
	rows.Close()
	m := GuestMenu{Outlet: t.storeName, Table: t.tableName, Currency: t.currency, Items: []GuestMenuItem{}}
	for _, it := range items {
		if !it.Outlet.Available || !sellsOn(it.Outlet, "dine_in") {
			continue
		}
		g := GuestMenuItem{ID: it.ID, Name: it.Name, Description: it.Description, FoodType: it.FoodType, Price: it.Outlet.Price,
			Variants: it.Variants, AddonGroups: it.AddonGroups, Category: "Other"}
		if it.CategoryID != nil {
			g.Category = names[*it.CategoryID]
		}
		m.Items = append(m.Items, g)
	}
	return m, rows.Err()
}

// GuestLine is what guests see of their table's order.
type GuestLine struct {
	Name     string  `json:"name"`
	Quantity float64 `json:"quantity"`
	Amount   int64   `json:"amount"`
	Status   string  `json:"status"` // waiting (for a waiter) | accepted | in_kitchen | rejected
}

type GuestOrder struct {
	Table string      `json:"table"`
	Lines []GuestLine `json:"lines"`
	Total int64       `json:"total"`
}

type GuestOrderInput struct {
	Lines []LineInput `json:"lines"`
}

const maxPendingGuestLines = 50

// PlaceGuestOrder adds a guest's items to the table's running order, opening one if the table is free.
func (s *Service) PlaceGuestOrder(ctx context.Context, token string, in GuestOrderInput) (GuestOrder, error) {
	t, err := s.qrLookup(ctx, token)
	if err != nil {
		return GuestOrder{}, err
	}
	if len(in.Lines) == 0 || len(in.Lines) > 20 {
		return GuestOrder{}, apperr.Invalidf("lines", "1–20 items")
	}
	for i := range in.Lines {
		in.Lines[i].Course, in.Lines[i].Seat = 0, 0
		if utf8.RuneCountInString(in.Lines[i].Note) > 200 {
			return GuestOrder{}, apperr.Invalidf("lines", "notes up to 200 characters")
		}
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// The table row lock serialises guests ordering at the same table.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM restaurant_tables WHERE id = $1 FOR UPDATE`, t.tableID); err != nil {
			return err
		}
		var orderID, status string
		var pending int
		err := tx.QueryRow(ctx, `SELECT o.id, o.status, (SELECT count(*) FROM restaurant_order_lines l WHERE l.order_id = o.id
			AND l.guest AND NOT l.accepted AND NOT l.voided) FROM restaurant_orders o
			WHERE o.table_id = $1 AND o.status IN ('open', 'billed') FOR UPDATE`, t.tableID).Scan(&orderID, &status, &pending)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			number, err := nextNumber(ctx, tx, t.storeID, "next_order_no")
			if err != nil {
				return err
			}
			bid, err := s.biz.StoreBusiness(ctx, t.storeID)
			if err != nil {
				return err
			}
			scBps, scRate, err := s.serviceCharge(ctx, tx, bid, t.storeID, "dine_in")
			if err != nil {
				return err
			}
			if err := tx.QueryRow(ctx, `INSERT INTO restaurant_orders (store_id, business_id, number, type, table_id, note,
				service_charge_bps, service_charge_rate) VALUES ($1, $2, $3, 'dine_in', $4, 'Ordered from the table', $5, $6) RETURNING id`,
				t.storeID, bid, number, t.tableID, scBps, scRate).Scan(&orderID); err != nil {
				return err
			}
		case err != nil:
			return err
		case status != "open":
			return &apperr.Conflict{Field: "table", Message: "the bill is on its way: ask your waiter to add more"}
		case pending+len(in.Lines) > maxPendingGuestLines:
			return &apperr.Conflict{Field: "lines", Message: "a waiter will be with you shortly"}
		}
		return s.addLines(ctx, tx, "", t.storeID, orderID, "dine_in", in.Lines, true)
	})
	if err != nil {
		return GuestOrder{}, err
	}
	return s.GuestOrder(ctx, token)
}

// GuestOrder shows the table's running order to the guest.
func (s *Service) GuestOrder(ctx context.Context, token string) (GuestOrder, error) {
	t, err := s.qrLookup(ctx, token)
	if err != nil {
		return GuestOrder{}, err
	}
	g := GuestOrder{Table: t.tableName, Lines: []GuestLine{}}
	rows, err := s.pool.Query(ctx, `SELECT l.name, l.quantity_milli, l.unit_price, l.guest, l.accepted, l.voided, l.kot_id IS NOT NULL
		FROM restaurant_order_lines l JOIN restaurant_orders o ON o.id = l.order_id
		WHERE o.table_id = $1 AND o.status IN ('open', 'billed') AND (NOT l.voided OR l.guest) ORDER BY l.position`, t.tableID)
	if err != nil {
		return g, err
	}
	defer rows.Close()
	for rows.Next() {
		var l GuestLine
		var m, price int64
		var guest, accepted, voided, sent bool
		if err := rows.Scan(&l.Name, &m, &price, &guest, &accepted, &voided, &sent); err != nil {
			return g, err
		}
		l.Quantity, l.Amount = float64(m)/1000, price*m/1000
		switch {
		case voided:
			l.Status = "rejected"
		case !accepted:
			l.Status = "waiting"
		case sent:
			l.Status = "in_kitchen"
		default:
			l.Status = "accepted"
		}
		if !voided {
			g.Total += l.Amount
		}
		g.Lines = append(g.Lines, l)
	}
	return g, rows.Err()
}

type GuestLinesInput struct {
	Accept []string `json:"accept"`
	Reject []string `json:"reject"`
}

// ReviewGuestLines accepts (they can go to the kitchen) or rejects (voided) items guests ordered from the QR code.
func (s *Service) ReviewGuestLines(ctx context.Context, userID, storeID, orderID string, in GuestLinesInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	for _, id := range append(append([]string{}, in.Accept...), in.Reject...) {
		if !apperr.IsUUID(id) {
			return Order{}, apperr.Invalidf("accept", "unknown line")
		}
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, _, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if status != "open" {
			return apperr.Invalidf("status", "only open orders")
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_order_lines SET accepted = true WHERE order_id = $1 AND id = ANY($2::uuid[])
			AND guest AND NOT voided`, orderID, in.Accept); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_order_lines SET voided = true, void_reason = 'Not accepted'
			WHERE order_id = $1 AND id = ANY($2::uuid[]) AND guest AND NOT accepted`, orderID, in.Reject); err != nil {
			return err
		}
		return s.recalc(ctx, tx, orderID)
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}
