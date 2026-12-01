package restaurant

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Order types and their flow:
//
//	dine_in / takeaway / delivery: open → (lines, KOTs) → billed → paid; cancelled from open or billed.
//	online (Swiggy, Zomato…): placed → accepted (KOTs sent) → ready → dispatched → completed (paid online);
//	  cancelled before completion. Online orders have status open until completed, and online_status says where they are.
var orderTypes = map[string]bool{"dine_in": true, "takeaway": true, "delivery": true}

type Line struct {
	ID         string  `json:"id"`
	ItemID     *string `json:"itemId"` // null: an online item that isn't on our menu
	Name       string  `json:"name"`
	Station    string  `json:"station"`
	Quantity   float64 `json:"quantity"`
	UnitPrice  int64   `json:"unitPrice"`
	TaxRateBps int     `json:"taxRateBps"`
	Note       string  `json:"note"`
	Amount     int64   `json:"amount"` // unit price × quantity
	KOTID      *string `json:"kotId"`  // null: not sent to the kitchen yet
	KOTNumber  *int64  `json:"kotNumber"`
	Voided     bool    `json:"voided"`
	VoidReason string  `json:"voidReason"`
}

type Payment struct {
	ID        string    `json:"id"`
	Method    string    `json:"method"`
	Amount    int64     `json:"amount"`
	Reference string    `json:"reference"`
	CreatedAt time.Time `json:"createdAt"`
}

type KOTRef struct {
	ID      string `json:"id"`
	Number  int64  `json:"number"`
	Station string `json:"station"`
	Status  string `json:"status"`
}

type Rider struct {
	Status string `json:"status"`
	Name   string `json:"name"`
	Phone  string `json:"phone"`
}

// OnlineInfo is set on orders from online channels.
type OnlineInfo struct {
	Provider        string `json:"provider"`
	Platform        string `json:"platform"`
	ExternalID      string `json:"externalId"`
	PlatformOrderID string `json:"platformOrderId"`
	Status          string `json:"status"` // placed | accepted | ready | dispatched | completed | cancelled
	PaymentMethod   string `json:"paymentMethod"`
	// What the platform charged the customer (lines + charges − discount, tax included). Completion records this as
	// the payment; it can differ from Total (our lines) by the platform's charges and discounts.
	PlatformTotal    *int64 `json:"platformTotal"`
	PlatformCharges  int64  `json:"platformCharges"`  // packaging, delivery…
	PlatformDiscount int64  `json:"platformDiscount"` // promotions
	PlatformTax      *int64 `json:"platformTax"`
	Rider            Rider  `json:"rider"`
}

type Order struct {
	ID           string      `json:"id"`
	StoreID      string      `json:"storeId"`
	Number       int64       `json:"number"`
	OrderNo      string      `json:"orderNo"` // outlet code + number, e.g. "MAIN-0042"
	Type         string      `json:"type"`    // dine_in | takeaway | delivery | online
	Channel      string      `json:"channel"` // pos | swiggy | zomato…
	Table        *Table      `json:"table"`
	Covers       int         `json:"covers"`
	Status       string      `json:"status"` // open | billed | paid | cancelled
	Customer     Customer    `json:"customer"`
	Note         string      `json:"note"`
	DiscountBps  int         `json:"discountBps"`
	Subtotal     int64       `json:"subtotal"`
	Discount     int64       `json:"discount"`
	Tax          int64       `json:"tax"`
	Total        int64       `json:"total"`
	Paid         int64       `json:"paid"`
	Change       int64       `json:"change"`
	Balance      int64       `json:"balance"` // total − paid (≥ 0)
	CancelReason string      `json:"cancelReason"`
	WaiterName   string      `json:"waiterName"`
	Lines        []Line      `json:"lines"`
	KOTs         []KOTRef    `json:"kots"`
	Payments     []Payment   `json:"payments"`
	Online       *OnlineInfo `json:"online"`
	CreatedAt    time.Time   `json:"createdAt"`
	BilledAt     *time.Time  `json:"billedAt"`
	ClosedAt     *time.Time  `json:"closedAt"`
}

type Customer struct {
	Name    string `json:"name"`
	Phone   string `json:"phone"`
	Address string `json:"address"`
}

const orderSelect = `SELECT o.id, o.store_id, o.number, st.code, o.type, o.channel, t.id, t.name, t.area, t.seats, o.covers,
	o.status, o.customer_name, o.customer_phone, o.customer_address, o.note, o.discount_bps, o.subtotal, o.discount, o.tax,
	o.total, o.paid, o.change, o.cancel_reason, COALESCE(NULLIF(u.name, ''), u.email, ''), o.created_at, o.billed_at,
	o.closed_at, c.provider, o.external_id, o.platform_order_id, o.online_status, o.payment_method, o.platform_total,
	o.platform_charges, o.platform_discount, o.platform_tax, o.rider_status, o.rider_name, o.rider_phone
	FROM restaurant_orders o
	JOIN stores st ON st.id = o.store_id
	LEFT JOIN restaurant_tables t ON t.id = o.table_id
	LEFT JOIN users u ON u.id = o.created_by
	LEFT JOIN restaurant_channel_connections c ON c.id = o.connection_id`

func scanOrder(row pgx.Row) (Order, error) {
	var o Order
	var code string
	var tID, tName, tArea *string
	var tSeats *int
	var provider, externalID, onlineStatus *string
	var on OnlineInfo
	err := row.Scan(&o.ID, &o.StoreID, &o.Number, &code, &o.Type, &o.Channel, &tID, &tName, &tArea, &tSeats, &o.Covers,
		&o.Status, &o.Customer.Name, &o.Customer.Phone, &o.Customer.Address, &o.Note, &o.DiscountBps, &o.Subtotal, &o.Discount,
		&o.Tax, &o.Total, &o.Paid, &o.Change, &o.CancelReason, &o.WaiterName, &o.CreatedAt, &o.BilledAt, &o.ClosedAt,
		&provider, &externalID, &on.PlatformOrderID, &onlineStatus, &on.PaymentMethod, &on.PlatformTotal,
		&on.PlatformCharges, &on.PlatformDiscount, &on.PlatformTax, &on.Rider.Status, &on.Rider.Name, &on.Rider.Phone)
	if errors.Is(err, pgx.ErrNoRows) {
		return o, apperr.ErrNotFound
	}
	if err != nil {
		return o, err
	}
	o.OrderNo = fmt.Sprintf("%s-%04d", code, o.Number)
	if tID != nil {
		o.Table = &Table{ID: *tID, Name: *tName, Area: *tArea, Seats: *tSeats, Active: true}
	}
	if onlineStatus != nil {
		on.Status, on.Platform = *onlineStatus, o.Channel
		if provider != nil {
			on.Provider = *provider
		}
		if externalID != nil {
			on.ExternalID = *externalID
		}
		o.Online = &on
	}
	o.Balance = max(o.Total-o.Paid, 0)
	return o, nil
}

// loadDetails fills lines, KOTs and payments.
func (s *Service) loadDetails(ctx context.Context, q querier, list []Order) error {
	if len(list) == 0 {
		return nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID], ids[i] = i, list[i].ID
		list[i].Lines, list[i].KOTs, list[i].Payments = []Line{}, []KOTRef{}, []Payment{}
	}
	rows, err := q.Query(ctx, `SELECT l.order_id, l.id, l.item_id, l.name, l.station, l.quantity_milli, l.unit_price,
		l.tax_rate_bps, l.note, l.kot_id, k.number, l.voided, l.void_reason
		FROM restaurant_order_lines l LEFT JOIN restaurant_kots k ON k.id = l.kot_id
		WHERE l.order_id = ANY($1::uuid[]) ORDER BY l.order_id, l.position`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var oid string
		var l Line
		var m int64
		if err := rows.Scan(&oid, &l.ID, &l.ItemID, &l.Name, &l.Station, &m, &l.UnitPrice, &l.TaxRateBps, &l.Note, &l.KOTID,
			&l.KOTNumber, &l.Voided, &l.VoidReason); err != nil {
			rows.Close()
			return err
		}
		l.Quantity, l.Amount = qty.FromMilli(m), qty.Amount(l.UnitPrice, m)
		list[idx[oid]].Lines = append(list[idx[oid]].Lines, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = q.Query(ctx, `SELECT order_id, id, number, station, status FROM restaurant_kots
		WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, number`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var oid string
		var k KOTRef
		if err := rows.Scan(&oid, &k.ID, &k.Number, &k.Station, &k.Status); err != nil {
			rows.Close()
			return err
		}
		list[idx[oid]].KOTs = append(list[idx[oid]].KOTs, k)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = q.Query(ctx, `SELECT order_id, id, method, amount, reference, created_at FROM restaurant_payments
		WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, created_at`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var oid string
		var p Payment
		if err := rows.Scan(&oid, &p.ID, &p.Method, &p.Amount, &p.Reference, &p.CreatedAt); err != nil {
			return err
		}
		list[idx[oid]].Payments = append(list[idx[oid]].Payments, p)
	}
	return rows.Err()
}

func (s *Service) order(ctx context.Context, q querier, storeID, id string) (Order, error) {
	o, err := scanOrder(q.QueryRow(ctx, orderSelect+` WHERE o.id = $1 AND o.store_id = $2`, id, storeID))
	if err != nil {
		return o, err
	}
	list := []Order{o}
	err = s.loadDetails(ctx, q, list)
	return list[0], err
}

// Order returns one order of an outlet.
func (s *Service) Order(ctx context.Context, userID, storeID, id string) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(id) {
		return Order{}, apperr.ErrNotFound
	}
	return s.order(ctx, s.pool, storeID, strings.ToLower(id))
}

type OrderQuery struct {
	Status        string // "" all, "running" (open + billed), or one status
	Type          string
	Date          string // YYYY-MM-DD in the outlet's time zone
	Q             string // order number, customer, platform order ID
	Limit, Offset int
}

var orderStatuses = map[string]bool{"open": true, "billed": true, "paid": true, "cancelled": true}

// Orders lists an outlet's orders, newest first.
func (s *Service) Orders(ctx context.Context, userID, storeID string, q OrderQuery) ([]Order, int, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return nil, 0, err
	}
	args := []any{storeID}
	where := ` WHERE o.store_id = $1`
	add := func(cond string, v any) {
		args = append(args, v)
		where += " AND " + strings.ReplaceAll(cond, "$?", "$"+strconv.Itoa(len(args)))
	}
	switch {
	case q.Status == "running":
		where += ` AND o.status IN ('open', 'billed')`
	case orderStatuses[q.Status]:
		add(`o.status = $?`, q.Status)
	case q.Status != "":
		return nil, 0, apperr.Invalidf("status", "running, open, billed, paid or cancelled")
	}
	if q.Type != "" {
		add(`o.type = $?`, q.Type)
	}
	if q.Date != "" {
		from, to, _, err := s.day(ctx, storeID, q.Date)
		if err != nil {
			return nil, 0, err
		}
		add(`o.created_at >= $?`, from)
		add(`o.created_at < $?`, to)
	}
	if t := strings.TrimSpace(q.Q); t != "" {
		add(`(o.number::text = $? OR lower(o.customer_name) LIKE '%' || lower($?) || '%' OR o.customer_phone LIKE '%' || $? || '%'
			OR o.platform_order_id = $?)`, t)
	}
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM restaurant_orders o`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, orderSelect+where+fmt.Sprintf(` ORDER BY o.created_at DESC LIMIT $%d OFFSET $%d`, len(args)-1, len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Order, error) { return scanOrder(r) })
	if err != nil {
		return nil, 0, err
	}
	return out, total, s.loadDetails(ctx, s.pool, out)
}

type LineInput struct {
	ItemID   string  `json:"itemId"`
	Quantity float64 `json:"quantity"`
	Note     string  `json:"note"`
}

type OrderInput struct {
	ID       string      `json:"id"` // optional client UUID: sending the same order again returns it
	Type     string      `json:"type"`
	TableID  string      `json:"tableId"`
	Covers   int         `json:"covers"`
	Customer Customer    `json:"customer"`
	Note     string      `json:"note"`
	Lines    []LineInput `json:"lines"`
}

func cleanText(field, v string, max int) (string, error) {
	v = strings.TrimSpace(v)
	if utf8.RuneCountInString(v) > max {
		return "", apperr.Invalidf(field, "too long")
	}
	return v, nil
}

func (c *Customer) clean() error {
	var err error
	if c.Name, err = cleanText("customer.name", c.Name, 120); err != nil {
		return err
	}
	if c.Phone, err = cleanText("customer.phone", c.Phone, 40); err != nil {
		return err
	}
	c.Address, err = cleanText("customer.address", c.Address, 500)
	return err
}

// nextNumber takes the outlet's next order or KOT number; the row lock serialises numbering per outlet.
func nextNumber(ctx context.Context, tx pgx.Tx, storeID, column string) (int64, error) {
	if _, err := tx.Exec(ctx, `INSERT INTO restaurant_settings (store_id) VALUES ($1) ON CONFLICT DO NOTHING`, storeID); err != nil {
		return 0, err
	}
	var n int64
	err := tx.QueryRow(ctx, `UPDATE restaurant_settings SET `+column+` = `+column+` + 1 WHERE store_id = $1
		RETURNING `+column+` - 1`, storeID).Scan(&n)
	return n, err
}

// CreateOrder opens a dine-in (on a free table), takeaway or delivery order, optionally with its first lines.
func (s *Service) CreateOrder(ctx context.Context, userID, storeID string, in OrderInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !orderTypes[in.Type] {
		return Order{}, apperr.Invalidf("type", "dine_in, takeaway or delivery")
	}
	if in.ID != "" {
		if !apperr.IsUUID(in.ID) {
			return Order{}, apperr.Invalidf("id", "a UUID")
		}
		in.ID = strings.ToLower(in.ID)
		if o, err := s.order(ctx, s.pool, storeID, in.ID); err == nil {
			return o, nil // sent again
		} else if !errors.Is(err, apperr.ErrNotFound) {
			return Order{}, err
		}
	}
	if in.Type == "dine_in" && !apperr.IsUUID(in.TableID) {
		return Order{}, apperr.Invalidf("tableId", "choose a table")
	}
	if in.Type != "dine_in" && in.TableID != "" {
		return Order{}, apperr.Invalidf("tableId", "only dine-in orders have a table")
	}
	if in.Covers < 0 || in.Covers > 200 {
		return Order{}, apperr.Invalidf("covers", "0–200")
	}
	if err := in.Customer.clean(); err != nil {
		return Order{}, err
	}
	var err error
	if in.Note, err = cleanText("note", in.Note, 500); err != nil {
		return Order{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var tableID *string
		if in.Type == "dine_in" {
			if err := checkTable(ctx, tx, storeID, in.TableID); err != nil {
				return err
			}
			tableID = &in.TableID
		}
		number, err := nextNumber(ctx, tx, storeID, "next_order_no")
		if err != nil {
			return err
		}
		var idArg *string
		if in.ID != "" {
			idArg = &in.ID
		}
		err = tx.QueryRow(ctx, `INSERT INTO restaurant_orders (id, store_id, business_id, number, type, table_id, covers,
			customer_name, customer_phone, customer_address, note, created_by)
			SELECT COALESCE($1::uuid, gen_random_uuid()), s.id, s.business_id, $3, $4, $5, $6, $7, $8, $9, $10, $11
			FROM stores s WHERE s.id = $2 RETURNING id`,
			idArg, storeID, number, in.Type, tableID, in.Covers, in.Customer.Name, in.Customer.Phone, in.Customer.Address,
			in.Note, userID).Scan(&id)
		if name, ok := apperr.UniqueViolation(err); ok && name == "restaurant_orders_table_open_key" {
			return &apperr.Conflict{Field: "tableId", Message: "this table already has a running order"}
		}
		if err != nil {
			return err
		}
		if len(in.Lines) > 0 {
			return s.addLines(ctx, tx, userID, storeID, id, in.Lines)
		}
		return nil
	})
	if pk, ok := apperr.UniqueViolation(err); ok && pk == "restaurant_orders_pkey" {
		return s.order(ctx, s.pool, storeID, in.ID) // the same order arrived twice at once
	}
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, id)
}

// lockOrder locks an order row and returns its status, type and online status.
func lockOrder(ctx context.Context, tx pgx.Tx, storeID, id string) (status, typ string, err error) {
	err = tx.QueryRow(ctx, `SELECT status, type FROM restaurant_orders WHERE id = $1 AND store_id = $2 FOR UPDATE`, id, storeID).
		Scan(&status, &typ)
	if errors.Is(err, pgx.ErrNoRows) {
		err = apperr.ErrNotFound
	}
	return status, typ, err
}

// AddLines adds items to an open order (not sent to the kitchen until SendKOT).
func (s *Service) AddLines(ctx context.Context, userID, storeID, orderID string, lines []LineInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, typ, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if status != "open" {
			return apperr.Invalidf("status", "the bill is printed: reopen it to add items")
		}
		if typ == "online" {
			return apperr.Invalidf("type", "online orders can't be changed here")
		}
		return s.addLines(ctx, tx, userID, storeID, orderID, lines)
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

func (s *Service) addLines(ctx context.Context, tx pgx.Tx, userID, storeID, orderID string, lines []LineInput) error {
	if len(lines) == 0 || len(lines) > 100 {
		return apperr.Invalidf("lines", "1–100 items")
	}
	ids := make([]string, 0, len(lines))
	for i, l := range lines {
		f := fmt.Sprintf("lines[%d]", i)
		if !apperr.IsUUID(l.ItemID) {
			return apperr.Invalidf(f+".itemId", "unknown item")
		}
		if m, ok := qty.ToMilli(l.Quantity); !ok || m <= 0 {
			return apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
		}
		if utf8.RuneCountInString(l.Note) > 200 {
			return apperr.Invalidf(f+".note", "too long")
		}
		ids = append(ids, strings.ToLower(l.ItemID))
	}
	menu, err := s.outletMenu(ctx, tx, storeID, ids)
	if err != nil {
		return err
	}
	byID := map[string]Item{}
	for _, it := range menu {
		byID[it.ID] = it
	}
	var pos int
	if err := tx.QueryRow(ctx, `SELECT COALESCE(max(position), -1) + 1 FROM restaurant_order_lines WHERE order_id = $1`, orderID).Scan(&pos); err != nil {
		return err
	}
	for i, l := range lines {
		it, ok := byID[strings.ToLower(l.ItemID)]
		if !ok {
			return apperr.Invalidf(fmt.Sprintf("lines[%d].itemId", i), "not on the menu")
		}
		if !it.Outlet.Enabled {
			return apperr.Invalidf(fmt.Sprintf("lines[%d].itemId", i), it.Name+" is switched off today")
		}
		m, _ := qty.ToMilli(l.Quantity)
		if _, err := tx.Exec(ctx, `INSERT INTO restaurant_order_lines (order_id, position, item_id, name, station, quantity_milli,
			unit_price, tax_rate_bps, note, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
			orderID, pos, it.ID, it.Name, it.Station, m, it.Outlet.Price, it.TaxRateBps, strings.TrimSpace(l.Note), userID); err != nil {
			return err
		}
		pos++
	}
	return recalc(ctx, tx, orderID)
}

// recalc works out an order's totals from its lines: the bill discount comes off each line before tax. Line prices
// include tax per the business setting, unless the order says otherwise (online orders priced before tax).
func recalc(ctx context.Context, tx pgx.Tx, orderID string) error {
	var includeTax bool
	var discountBps int
	if err := tx.QueryRow(ctx, `SELECT COALESCE(o.prices_include_tax, b.prices_include_tax), o.discount_bps
		FROM restaurant_orders o JOIN businesses b ON b.id = o.business_id
		WHERE o.id = $1`, orderID).Scan(&includeTax, &discountBps); err != nil {
		return err
	}
	rows, err := tx.Query(ctx, `SELECT quantity_milli, unit_price, tax_rate_bps FROM restaurant_order_lines WHERE order_id = $1 AND NOT voided`, orderID)
	if err != nil {
		return err
	}
	var subtotal, discount, tax, total int64
	for rows.Next() {
		var m, price int64
		var rate int
		if err := rows.Scan(&m, &price, &rate); err != nil {
			rows.Close()
			return err
		}
		amount := qty.Amount(price, m)
		d := money.DivRound(amount*int64(discountBps), 10000)
		t, tot := money.Tax(amount-d, rate, includeTax)
		subtotal, discount, tax, total = subtotal+amount, discount+d, tax+t, total+tot
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE restaurant_orders SET subtotal = $2, discount = $3, tax = $4, total = $5, updated_at = now() WHERE id = $1`,
		orderID, subtotal, discount, tax, total)
	return err
}

// VoidLine takes an item off an order. Items already sent to the kitchen need a manager (can_void) and a reason;
// their ingredients stay used.
func (s *Service) VoidLine(ctx context.Context, userID, storeID, orderID, lineID, reason string) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) || !apperr.IsUUID(lineID) {
		return Order{}, apperr.ErrNotFound
	}
	reason, err := cleanText("reason", reason, 200)
	if err != nil {
		return Order{}, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, typ, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if status != "open" || typ == "online" {
			return apperr.Invalidf("status", "only items of open orders can be voided (reopen the bill first)")
		}
		var sent, voided bool
		err = tx.QueryRow(ctx, `SELECT kot_id IS NOT NULL, voided FROM restaurant_order_lines WHERE id = $1 AND order_id = $2`,
			lineID, orderID).Scan(&sent, &voided)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		if voided {
			return nil
		}
		if sent {
			if err := s.biz.RequireStore(ctx, userID, CanVoid, storeID); err != nil {
				return err
			}
			if reason == "" {
				return apperr.Invalidf("reason", "say why (the kitchen has already started on it)")
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_order_lines SET voided = true, void_reason = $2 WHERE id = $1`, lineID, reason); err != nil {
			return err
		}
		return recalc(ctx, tx, orderID)
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

// MoveTable moves a dine-in order to another free table.
func (s *Service) MoveTable(ctx context.Context, userID, storeID, orderID, tableID string) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	if !apperr.IsUUID(tableID) {
		return Order{}, apperr.Invalidf("tableId", "choose a table")
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, typ, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if typ != "dine_in" || (status != "open" && status != "billed") {
			return apperr.Invalidf("type", "only running dine-in orders sit at tables")
		}
		if err := checkTable(ctx, tx, storeID, tableID); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE restaurant_orders SET table_id = $2, updated_at = now() WHERE id = $1`, orderID, tableID)
		if name, ok := apperr.UniqueViolation(err); ok && name == "restaurant_orders_table_open_key" {
			return &apperr.Conflict{Field: "tableId", Message: "that table has a running order"}
		}
		return err
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

// Bill prints the bill: everything must have gone to the kitchen; a discount needs the billing counter or a manager.
func (s *Service) Bill(ctx context.Context, userID, storeID, orderID string, discountBps int) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	if discountBps < 0 || discountBps > 10000 {
		return Order{}, apperr.Invalidf("discountBps", "0–10000 basis points")
	}
	if discountBps > 0 {
		if err := s.biz.RequireStore(ctx, userID, CanSettle, storeID); err != nil {
			return Order{}, err
		}
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, typ, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if typ == "online" {
			return apperr.Invalidf("type", "online orders are paid on the platform")
		}
		if status != "open" && status != "billed" {
			return apperr.Invalidf("status", "this order is closed")
		}
		var unsent, live int
		if err := tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE kot_id IS NULL), count(*) FROM restaurant_order_lines
			WHERE order_id = $1 AND NOT voided`, orderID).Scan(&unsent, &live); err != nil {
			return err
		}
		if live == 0 {
			return apperr.Invalidf("lines", "nothing to bill")
		}
		if unsent > 0 {
			return apperr.Invalidf("lines", "send the remaining items to the kitchen, or void them, first")
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET status = 'billed', discount_bps = $2, billed_at = now() WHERE id = $1`,
			orderID, discountBps); err != nil {
			return err
		}
		return recalc(ctx, tx, orderID)
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

// Reopen takes a billed order back to open (to add items). Not once payments were taken.
func (s *Service) Reopen(ctx context.Context, userID, storeID, orderID string) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanSettle, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, _, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if status != "billed" {
			return apperr.Invalidf("status", "only billed orders reopen")
		}
		tag, err := tx.Exec(ctx, `UPDATE restaurant_orders SET status = 'open', billed_at = NULL, updated_at = now()
			WHERE id = $1 AND paid = 0`, orderID)
		if err == nil && tag.RowsAffected() == 0 {
			return apperr.Invalidf("status", "payments were taken on this bill")
		}
		return err
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

type PaymentInput struct {
	Method    string `json:"method"` // cash | card | upi | other
	Amount    int64  `json:"amount"`
	Reference string `json:"reference"`
}

var payMethods = map[string]bool{"cash": true, "card": true, "upi": true, "other": true}

// Pay takes a payment on a billed order (split payments add up). Once paid in full the order closes and the table
// is free; only cash can be overpaid (the rest is change).
func (s *Service) Pay(ctx context.Context, userID, storeID, orderID string, in PaymentInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanSettle, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	if !payMethods[in.Method] {
		return Order{}, apperr.Invalidf("method", "cash, card, upi or other")
	}
	if in.Amount <= 0 {
		return Order{}, apperr.Invalidf("amount", "more than 0")
	}
	ref, err := cleanText("reference", in.Reference, 100)
	if err != nil {
		return Order{}, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, _, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if status != "billed" {
			return apperr.Invalidf("status", "print the bill first")
		}
		var total, paid int64
		if err := tx.QueryRow(ctx, `SELECT total, paid FROM restaurant_orders WHERE id = $1`, orderID).Scan(&total, &paid); err != nil {
			return err
		}
		due := total - paid
		change := int64(0)
		if in.Amount > due {
			if in.Method != "cash" {
				return apperr.Invalidf("amount", fmt.Sprintf("only %d is due (only cash can be overpaid)", due))
			}
			change = in.Amount - due
		}
		if _, err := tx.Exec(ctx, `INSERT INTO restaurant_payments (order_id, method, amount, reference, created_by) VALUES ($1, $2, $3, $4, $5)`,
			orderID, in.Method, in.Amount, ref, userID); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE restaurant_orders SET paid = paid + $2, change = $3,
			status = CASE WHEN paid + $2 >= total THEN 'paid' ELSE status END,
			closed_at = CASE WHEN paid + $2 >= total THEN now() ELSE closed_at END, updated_at = now() WHERE id = $1`,
			orderID, in.Amount, change)
		return err
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

// Cancel cancels an order that hasn't been paid (managers). Tickets the kitchen hasn't started give their
// ingredients back; anything already cooking or cooked stays used.
func (s *Service) Cancel(ctx context.Context, userID, storeID, orderID, reason string) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanVoid, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	reason, err := cleanText("reason", reason, 200)
	if err != nil {
		return Order{}, err
	}
	if reason == "" {
		return Order{}, apperr.Invalidf("reason", "say why")
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, typ, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if typ == "online" {
			return apperr.Invalidf("type", "cancel online orders from the online orders screen (the platform is told)")
		}
		if status != "open" && status != "billed" {
			return apperr.Invalidf("status", "this order is closed")
		}
		var paid int64
		if err := tx.QueryRow(ctx, `SELECT paid FROM restaurant_orders WHERE id = $1`, orderID).Scan(&paid); err != nil {
			return err
		}
		if paid > 0 {
			return apperr.Invalidf("status", "payments were taken on this bill")
		}
		return cancelOrder(ctx, tx, storeID, orderID, userID, reason)
	})
	if err != nil {
		return Order{}, err
	}
	s.stockChanged(ctx, storeID)
	return s.order(ctx, s.pool, storeID, orderID)
}

func cancelOrder(ctx context.Context, tx pgx.Tx, storeID, orderID, userID, reason string) error {
	rows, err := tx.Query(ctx, `SELECT id FROM restaurant_kots WHERE order_id = $1 AND status = 'new' FOR UPDATE`, orderID)
	if err != nil {
		return err
	}
	kots, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, k := range kots {
		if err := consumeKOT(ctx, tx, storeID, k, userID, 1, "kot_cancelled"); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE restaurant_kots SET status = 'cancelled', updated_at = now() WHERE order_id = $1
		AND status IN ('new', 'preparing')`, orderID); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE restaurant_orders SET status = 'cancelled', cancel_reason = $2, closed_at = now(), updated_at = now()
		WHERE id = $1`, orderID, reason)
	return err
}
