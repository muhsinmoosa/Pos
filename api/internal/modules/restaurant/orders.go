package restaurant

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/qty"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

// Order types and their flow:
//
//	dine_in / takeaway / delivery: open → (lines, KOTs) → billed → paid; cancelled from open or billed.
//	online (Swiggy, Zomato…): placed → accepted (KOTs sent) → ready → dispatched → completed (paid online);
//	  cancelled before completion. Online orders have status open until completed, and online_status says where they are.
var orderTypes = map[string]bool{"dine_in": true, "takeaway": true, "delivery": true}

type Line struct {
	ID         string     `json:"id"`
	ItemID     *string    `json:"itemId"` // null: an online item that isn't on our menu
	VariantID  *string    `json:"variantId"`
	Name       string     `json:"name"` // with the variant: "Chicken biryani (Half)"
	Station    string     `json:"station"`
	Quantity   float64    `json:"quantity"`
	UnitPrice  int64      `json:"unitPrice"` // variant price + add-ons
	TaxRateBps int        `json:"taxRateBps"`
	TaxCode    string     `json:"taxCode"`
	Note       string     `json:"note"`
	Modifiers  []Modifier `json:"modifiers"`
	Parts      []LinePart `json:"parts"` // combos
	Course     int        `json:"course"`
	Seat       int        `json:"seat"`
	Guest      bool       `json:"guest"`    // ordered from the table's QR code
	Accepted   bool       `json:"accepted"` // guest lines wait for a waiter before the kitchen sees them
	Amount     int64      `json:"amount"`   // unit price × quantity
	Discount   int64      `json:"discount"` // its share of the bill discount
	Taxable    int64      `json:"taxable"`
	Tax        int64      `json:"tax"`
	Total      int64      `json:"total"`
	// Tax by component (CGST/SGST, IGST, VAT…), as worked out when the order last changed.
	TaxComponents []tax.Amount `json:"taxComponents"`
	KOTID         *string      `json:"kotId"` // null: not sent to the kitchen yet
	KOTNumber     *int64       `json:"kotNumber"`
	Voided        bool         `json:"voided"`
	VoidReason    string       `json:"voidReason"`
	// RefundedQuantity is how much of the line credit notes gave back (paid bills).
	RefundedQuantity float64 `json:"refundedQuantity"`
}

type Payment struct {
	ID        string    `json:"id"`
	Method    string    `json:"method"`
	Amount    int64     `json:"amount"`
	Tip       int64     `json:"tip"`
	Change    int64     `json:"change"`
	Reference string    `json:"reference"`
	CreatedAt time.Time `json:"createdAt"`
}

// Charge is a service or packaging charge on an order, with its tax.
type Charge struct {
	Kind          string       `json:"kind"` // service | packaging
	Name          string       `json:"name"`
	RateBps       int          `json:"rateBps"` // service charge rate
	TaxCode       string       `json:"taxCode"`
	Taxable       int64        `json:"taxable"`
	Tax           int64        `json:"tax"`
	Total         int64        `json:"total"`
	TaxComponents []tax.Amount `json:"taxComponents"`
}

// CheckRef is a check split off an order.
type CheckRef struct {
	ID      string `json:"id"`
	Number  int64  `json:"number"`
	OrderNo string `json:"orderNo"`
	Status  string `json:"status"`
	Total   int64  `json:"total"`
	Paid    int64  `json:"paid"`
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
	ID          string   `json:"id"`
	StoreID     string   `json:"storeId"`
	Number      int64    `json:"number"`
	OrderNo     string   `json:"orderNo"` // outlet code + number, e.g. "MAIN-0042"
	Type        string   `json:"type"`    // dine_in | takeaway | delivery | online
	Channel     string   `json:"channel"` // pos | swiggy | zomato…
	Table       *Table   `json:"table"`
	Covers      int      `json:"covers"`
	Status      string   `json:"status"` // open | billed | paid | cancelled
	CustomerID  *string  `json:"customerId"`
	Customer    Customer `json:"customer"`
	Note        string   `json:"note"`
	DiscountBps int      `json:"discountBps"`
	Subtotal    int64    `json:"subtotal"`
	Discount    int64    `json:"discount"`
	Tax         int64    `json:"tax"` // lines and charges
	// ChargesTotal is the service and packaging charges with their tax (in Total).
	ChargesTotal      int64        `json:"chargesTotal"`
	Charges           []Charge     `json:"charges"`
	ServiceChargeBps  int          `json:"serviceChargeBps"`
	RoundOff          int64        `json:"roundOff"`
	Total             int64        `json:"total"`
	Paid              int64        `json:"paid"`
	Change            int64        `json:"change"`
	Tips              int64        `json:"tips"`         // on top of the bill, not revenue
	PointsEarned      int64        `json:"pointsEarned"` // loyalty points the customer earned on it
	Refunded          int64        `json:"refunded"`     // credit notes against this bill
	Refunds           []RefundRef  `json:"refunds"`
	Balance           int64        `json:"balance"`      // total − paid (≥ 0)
	InvoiceNo         string       `json:"invoiceNo"`
	SellerRegion      string       `json:"sellerRegion"`
	PlaceOfSupply     string       `json:"placeOfSupply"`
	InterRegion       bool         `json:"interRegion"`
	TaxSummary        []tax.Amount `json:"taxSummary"` // by component, lines and charges
	ParentID          *string      `json:"parentId"`   // a check split off this order
	MergedInto        *string      `json:"mergedInto"`
	Checks            []CheckRef   `json:"checks"` // checks split off this order
	PendingGuestLines int          `json:"pendingGuestLines"`
	CancelReason      string       `json:"cancelReason"`
	WaiterName        string       `json:"waiterName"`
	Lines             []Line       `json:"lines"`
	KOTs              []KOTRef     `json:"kots"`
	Payments          []Payment    `json:"payments"`
	Online            *OnlineInfo  `json:"online"`
	CreatedAt         time.Time    `json:"createdAt"`
	BilledAt          *time.Time   `json:"billedAt"`
	ClosedAt          *time.Time   `json:"closedAt"`

	includeTax bool // line prices include tax
}

type Customer struct {
	Name    string `json:"name"`
	Phone   string `json:"phone"`
	Address string `json:"address"`
	TaxID   string `json:"taxId"`  // from the linked customer: B2B
	Region  string `json:"region"` // from the linked customer: place of supply
}

const orderSelect = `SELECT o.id, o.store_id, o.number, st.code, o.type, o.channel, t.id, t.name, t.area, t.seats, o.covers,
	o.status, o.customer_name, o.customer_phone, o.customer_address, o.note, o.discount_bps, o.subtotal, o.discount, o.tax,
	o.total, o.paid, o.change, o.cancel_reason, COALESCE(NULLIF(u.name, ''), u.email, ''), o.created_at, o.billed_at,
	o.closed_at, c.provider, o.external_id, o.platform_order_id, o.online_status, o.payment_method, o.platform_total,
	o.platform_charges, o.platform_discount, o.platform_tax, o.rider_status, o.rider_name, o.rider_phone,
	o.customer_id, COALESCE(cu.tax_id, ''), COALESCE(cu.region, ''), o.invoice_no, o.charges, o.round_off, o.tips,
	o.service_charge_bps, o.seller_region, o.place_of_supply, o.inter_region, o.parent_id, o.merged_into, o.points_earned, o.refunded,
	(SELECT COALESCE(o.prices_include_tax, b.prices_include_tax) FROM businesses b WHERE b.id = o.business_id)
	FROM restaurant_orders o
	JOIN stores st ON st.id = o.store_id
	LEFT JOIN customers cu ON cu.id = o.customer_id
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
	var invoice *int64
	err := row.Scan(&o.ID, &o.StoreID, &o.Number, &code, &o.Type, &o.Channel, &tID, &tName, &tArea, &tSeats, &o.Covers,
		&o.Status, &o.Customer.Name, &o.Customer.Phone, &o.Customer.Address, &o.Note, &o.DiscountBps, &o.Subtotal, &o.Discount,
		&o.Tax, &o.Total, &o.Paid, &o.Change, &o.CancelReason, &o.WaiterName, &o.CreatedAt, &o.BilledAt, &o.ClosedAt,
		&provider, &externalID, &on.PlatformOrderID, &onlineStatus, &on.PaymentMethod, &on.PlatformTotal,
		&on.PlatformCharges, &on.PlatformDiscount, &on.PlatformTax, &on.Rider.Status, &on.Rider.Name, &on.Rider.Phone,
		&o.CustomerID, &o.Customer.TaxID, &o.Customer.Region, &invoice, &o.ChargesTotal, &o.RoundOff, &o.Tips,
		&o.ServiceChargeBps, &o.SellerRegion, &o.PlaceOfSupply, &o.InterRegion, &o.ParentID, &o.MergedInto, &o.PointsEarned, &o.Refunded, &o.includeTax)
	if errors.Is(err, pgx.ErrNoRows) {
		return o, apperr.ErrNotFound
	}
	if err != nil {
		return o, err
	}
	o.OrderNo = fmt.Sprintf("%s-%04d", code, o.Number)
	if invoice != nil {
		o.InvoiceNo = invoiceNo(code, *invoice)
	}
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

// invoiceNo formats an invoice number: outlet code / number, e.g. "MAIN/00042".
func invoiceNo(code string, n int64) string { return fmt.Sprintf("%s/%05d", code, n) }

func isNoRows(err error) bool { return errors.Is(err, pgx.ErrNoRows) }

// lineRate is the tax rate a line was sold at: its snapshot, or its single legacy rate.
func lineRate(bps int, snapshot []byte) tax.Rate {
	if len(snapshot) > 0 {
		var r tax.Rate
		if json.Unmarshal(snapshot, &r) == nil {
			return r
		}
	}
	return tax.Legacy(bps)
}

// loadDetails fills lines, charges, KOTs, payments and split checks.
func (s *Service) loadDetails(ctx context.Context, q querier, list []Order) error {
	if len(list) == 0 {
		return nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID], ids[i] = i, list[i].ID
		list[i].Lines, list[i].KOTs, list[i].Payments = []Line{}, []KOTRef{}, []Payment{}
		list[i].Charges, list[i].Checks, list[i].TaxSummary = []Charge{}, []CheckRef{}, []tax.Amount{}
		list[i].Refunds = []RefundRef{}
	}
	rows, err := q.Query(ctx, `SELECT l.order_id, l.id, l.item_id, l.variant_id, l.name, l.station, l.quantity_milli, l.unit_price,
		l.tax_rate_bps, l.tax_rate, l.tax_code, l.note, l.modifiers, l.parts, l.course, l.seat, l.guest, l.accepted, l.discount,
		l.taxable, l.tax, l.total, l.tax_components, l.kot_id, k.number, l.voided, l.void_reason, l.refunded_quantity_milli
		FROM restaurant_order_lines l LEFT JOIN restaurant_kots k ON k.id = l.kot_id
		WHERE l.order_id = ANY($1::uuid[]) ORDER BY l.order_id, l.position`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var oid string
		var l Line
		var m, refunded int64
		var rate, mods, parts, comps []byte
		var taxable, tx, total *int64
		if err := rows.Scan(&oid, &l.ID, &l.ItemID, &l.VariantID, &l.Name, &l.Station, &m, &l.UnitPrice, &l.TaxRateBps, &rate,
			&l.TaxCode, &l.Note, &mods, &parts, &l.Course, &l.Seat, &l.Guest, &l.Accepted, &l.Discount, &taxable, &tx, &total,
			&comps, &l.KOTID, &l.KOTNumber, &l.Voided, &l.VoidReason, &refunded); err != nil {
			rows.Close()
			return err
		}
		l.Quantity, l.Amount, l.RefundedQuantity = qty.FromMilli(m), qty.Amount(l.UnitPrice, m), qty.FromMilli(refunded)
		l.Modifiers, l.Parts, l.TaxComponents = []Modifier{}, []LinePart{}, []tax.Amount{}
		_ = json.Unmarshal(mods, &l.Modifiers)
		_ = json.Unmarshal(parts, &l.Parts)
		if comps != nil && taxable != nil {
			_ = json.Unmarshal(comps, &l.TaxComponents)
			l.Taxable, l.Tax, l.Total = *taxable, *tx, *total
		} else { // lines from before tax components were stored
			o := list[idx[oid]]
			r := tax.Compute(l.Amount-l.Discount, lineRate(l.TaxRateBps, rate), o.includeTax, false)
			l.Taxable, l.Tax, l.Total, l.TaxComponents = r.Taxable, r.Tax, r.Total, r.Components
		}
		o := &list[idx[oid]]
		if !l.Voided {
			o.TaxSummary = tax.Add(o.TaxSummary, l.TaxComponents)
			if l.Guest && !l.Accepted {
				o.PendingGuestLines++
			}
		}
		o.Lines = append(o.Lines, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = q.Query(ctx, `SELECT order_id, kind, name, rate_bps, tax_code, taxable, tax, total, tax_components
		FROM restaurant_order_charges WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, kind DESC`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var oid string
		var c Charge
		var comps []byte
		if err := rows.Scan(&oid, &c.Kind, &c.Name, &c.RateBps, &c.TaxCode, &c.Taxable, &c.Tax, &c.Total, &comps); err != nil {
			rows.Close()
			return err
		}
		c.TaxComponents = []tax.Amount{}
		_ = json.Unmarshal(comps, &c.TaxComponents)
		o := &list[idx[oid]]
		o.Charges = append(o.Charges, c)
		o.TaxSummary = tax.Add(o.TaxSummary, c.TaxComponents)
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
	rows, err = q.Query(ctx, `SELECT o.parent_id, o.id, o.number, st.code, o.status, o.total, o.paid FROM restaurant_orders o
		JOIN stores st ON st.id = o.store_id WHERE o.parent_id = ANY($1::uuid[]) AND o.status <> 'cancelled'
		ORDER BY o.parent_id, o.number`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var oid, code string
		var c CheckRef
		if err := rows.Scan(&oid, &c.ID, &c.Number, &code, &c.Status, &c.Total, &c.Paid); err != nil {
			rows.Close()
			return err
		}
		c.OrderNo = fmt.Sprintf("%s-%04d", code, c.Number)
		list[idx[oid]].Checks = append(list[idx[oid]].Checks, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = q.Query(ctx, `SELECT order_id, id, method, amount, tip, change, reference, created_at FROM restaurant_payments
		WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, created_at`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var oid string
		var p Payment
		if err := rows.Scan(&oid, &p.ID, &p.Method, &p.Amount, &p.Tip, &p.Change, &p.Reference, &p.CreatedAt); err != nil {
			return err
		}
		list[idx[oid]].Payments = append(list[idx[oid]].Payments, p)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return loadRefundRefs(ctx, q, list, idx, ids)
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
	ID        string   `json:"id"` // optional client UUID: sending the same line again adds nothing
	ItemID    string   `json:"itemId"`
	VariantID string   `json:"variantId"`
	Addons    []string `json:"addons"` // add-on IDs
	Quantity  float64  `json:"quantity"`
	Note      string   `json:"note"`
	Course    int      `json:"course"` // 0 = none; "fire course N" sends course N
	Seat      int      `json:"seat"`   // 0 = shared; split by seat uses it
}

type OrderInput struct {
	ID         string      `json:"id"` // optional client UUID: sending the same order again returns it
	Type       string      `json:"type"`
	TableID    string      `json:"tableId"`
	Covers     int         `json:"covers"`
	CustomerID string      `json:"customerId"` // a core customer: B2B bills, credit, place of supply
	Customer   Customer    `json:"customer"`
	Note       string      `json:"note"`
	Lines      []LineInput `json:"lines"`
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

// nextNumber takes the outlet's next order, KOT, invoice, PO or GRN number; the row lock serialises numbering.
func nextNumber(ctx context.Context, tx pgx.Tx, storeID, column string) (int64, error) {
	if _, err := tx.Exec(ctx, `INSERT INTO restaurant_settings (store_id) VALUES ($1) ON CONFLICT DO NOTHING`, storeID); err != nil {
		return 0, err
	}
	var n int64
	err := tx.QueryRow(ctx, `UPDATE restaurant_settings SET `+column+` = `+column+` + 1 WHERE store_id = $1
		RETURNING `+column+` - 1`, storeID).Scan(&n)
	return n, err
}

// serviceCharge is what a new order of a type starts with: the outlet's rate and a snapshot of its tax.
func (s *Service) serviceCharge(ctx context.Context, q querier, businessID, storeID, typ string) (int, []byte, error) {
	st, err := s.settings(ctx, q, storeID)
	if err != nil || st.ServiceChargeBps == 0 || !slices.Contains(st.ServiceChargeTypes, typ) {
		return 0, nil, err
	}
	r, ok, err := s.biz.TaxRate(ctx, q, businessID, st.ServiceChargeTaxRateID)
	if err != nil || !ok {
		return st.ServiceChargeBps, nil, err
	}
	b, err := json.Marshal(r)
	return st.ServiceChargeBps, b, err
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
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Order{}, err
	}
	var customerID *string
	if in.CustomerID != "" {
		c, err := s.biz.CustomerForSale(ctx, s.pool, bid, in.CustomerID)
		if err != nil {
			return Order{}, err
		}
		customerID = &c.ID
		if in.Customer.Name == "" {
			in.Customer.Name = c.Name
		}
		if in.Customer.Phone == "" {
			in.Customer.Phone = c.Phone
		}
		if in.Customer.Address == "" {
			in.Customer.Address = c.Address
		}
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
		scBps, scRate, err := s.serviceCharge(ctx, tx, bid, storeID, in.Type)
		if err != nil {
			return err
		}
		var idArg *string
		if in.ID != "" {
			idArg = &in.ID
		}
		err = tx.QueryRow(ctx, `INSERT INTO restaurant_orders (id, store_id, business_id, number, type, table_id, covers,
			customer_name, customer_phone, customer_address, note, created_by, customer_id, service_charge_bps, service_charge_rate)
			SELECT COALESCE($1::uuid, gen_random_uuid()), s.id, s.business_id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
			FROM stores s WHERE s.id = $2 RETURNING id`,
			idArg, storeID, number, in.Type, tableID, in.Covers, in.Customer.Name, in.Customer.Phone, in.Customer.Address,
			in.Note, userID, customerID, scBps, scRate).Scan(&id)
		if name, ok := apperr.UniqueViolation(err); ok && name == "restaurant_orders_table_open_key" {
			return &apperr.Conflict{Field: "tableId", Message: "this table already has a running order"}
		}
		if err != nil {
			return err
		}
		if len(in.Lines) > 0 {
			return s.addLines(ctx, tx, userID, storeID, id, in.Type, in.Lines, false)
		}
		return s.recalc(ctx, tx, id)
	})
	if pk, ok := apperr.UniqueViolation(err); ok && pk == "restaurant_orders_pkey" {
		return s.order(ctx, s.pool, storeID, in.ID) // the same order arrived twice at once
	}
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, id)
}

// lockOrder locks an order row and returns its status and type.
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
		return s.addLines(ctx, tx, userID, storeID, orderID, typ, lines, false)
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

// addLines adds lines priced from the outlet menu: the dish must be on, sold on the order's channel and in its
// serving hours; variants and add-ons are checked and priced. Guest lines (QR ordering) wait for a waiter.
func (s *Service) addLines(ctx context.Context, tx pgx.Tx, userID, storeID, orderID, channel string, lines []LineInput, guest bool) error {
	if len(lines) == 0 || len(lines) > 100 {
		return apperr.Invalidf("lines", "1–100 items")
	}
	clientIDs := []string{}
	for i, l := range lines {
		f := fmt.Sprintf("lines[%d]", i)
		if !apperr.IsUUID(l.ItemID) {
			return apperr.Invalidf(f+".itemId", "unknown item")
		}
		if m, ok := qty.ToMilli(l.Quantity); !ok || m <= 0 || m > 1_000_000 {
			return apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
		}
		if utf8.RuneCountInString(l.Note) > 200 {
			return apperr.Invalidf(f+".note", "too long")
		}
		if l.Course < 0 || l.Course > 9 {
			return apperr.Invalidf(f+".course", "0–9")
		}
		if l.Seat < 0 || l.Seat > 50 {
			return apperr.Invalidf(f+".seat", "0–50")
		}
		if l.ID != "" {
			if !apperr.IsUUID(l.ID) {
				return apperr.Invalidf(f+".id", "a UUID")
			}
			clientIDs = append(clientIDs, strings.ToLower(l.ID))
		}
	}
	// Lines sent before (a retry after a lost answer) are skipped.
	seen := map[string]bool{}
	if len(clientIDs) > 0 {
		rows, err := tx.Query(ctx, `SELECT id, order_id FROM restaurant_order_lines WHERE id = ANY($1::uuid[])`, clientIDs)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id, oid string
			if err := rows.Scan(&id, &oid); err != nil {
				rows.Close()
				return err
			}
			if oid != orderID {
				rows.Close()
				return apperr.Invalidf("lines", "a line ID is already used on another order")
			}
			seen[id] = true
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
	}
	menu, err := s.outletMenu(ctx, tx, storeID, nil)
	if err != nil {
		return err
	}
	byID := map[string]Item{}
	for _, it := range menu {
		byID[it.ID] = it
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return err
	}
	var pos int
	if err := tx.QueryRow(ctx, `SELECT COALESCE(max(position), -1) + 1 FROM restaurant_order_lines WHERE order_id = $1`, orderID).Scan(&pos); err != nil {
		return err
	}
	rates := map[string][]byte{}
	var creator *string
	if !guest && userID != "" {
		creator = &userID
	}
	for i, l := range lines {
		if l.ID != "" && seen[strings.ToLower(l.ID)] {
			continue
		}
		f := fmt.Sprintf("lines[%d]", i)
		it, ok := byID[strings.ToLower(l.ItemID)]
		if !ok {
			return apperr.Invalidf(f+".itemId", "not on the menu")
		}
		if !it.Outlet.Enabled {
			return apperr.Invalidf(f+".itemId", it.Name+" is switched off today")
		}
		if !sellsOn(it.Outlet, channel) {
			return apperr.Invalidf(f+".itemId", it.Name+" isn't sold on "+strings.ReplaceAll(channel, "_", "-")+" orders")
		}
		if !it.Outlet.InWindow {
			return apperr.Invalidf(f+".itemId", it.Name+" isn't served at this time")
		}
		price, name, scale, mods, err := choose(it, f, l.VariantID, l.Addons)
		if err != nil {
			return err
		}
		var variantID *string
		if l.VariantID != "" {
			v := strings.ToLower(l.VariantID)
			variantID = &v
		}
		parts := make([]LinePart, 0, len(it.ComboParts))
		for _, p := range it.ComboParts {
			parts = append(parts, LinePart(p))
		}
		var rate []byte
		bps := it.TaxRateBps
		if it.TaxRateID != nil {
			if _, ok := rates[*it.TaxRateID]; !ok {
				r, ok, err := s.biz.TaxRate(ctx, tx, businessID, *it.TaxRateID)
				if err != nil {
					return err
				}
				if ok {
					rates[*it.TaxRateID], _ = json.Marshal(r)
				} else {
					rates[*it.TaxRateID] = nil
				}
			}
			rate = rates[*it.TaxRateID]
			if rate != nil {
				bps = lineRate(0, rate).TotalBps(false)
			}
		}
		modsJSON, _ := json.Marshal(mods)
		partsJSON, _ := json.Marshal(parts)
		var lineID *string
		if l.ID != "" {
			v := strings.ToLower(l.ID)
			lineID = &v
		}
		m, _ := qty.ToMilli(l.Quantity)
		if _, err := tx.Exec(ctx, `INSERT INTO restaurant_order_lines (id, order_id, position, item_id, name, station, quantity_milli,
			unit_price, tax_rate_bps, note, created_by, tax_rate, tax_code, packaging, variant_id, modifiers, parts, recipe_scale_milli,
			course, seat, guest, accepted)
			VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
			$19, $20, $21, $22)`,
			lineID, orderID, pos, it.ID, name, it.Station, m, price, bps, strings.TrimSpace(l.Note), creator, rate, it.TaxCode,
			it.PackagingCharge, variantID, modsJSON, partsJSON, scale, l.Course, l.Seat, guest, !guest); err != nil {
			return err
		}
		pos++
	}
	return s.recalc(ctx, tx, orderID)
}

// VoidInput: sent lines need a reason, and a manager (can_void) or a manager's PIN.
type VoidInput struct {
	Reason      string `json:"reason"`
	ApprovalPin string `json:"approvalPin"`
}

// VoidLine takes an item off an order. Items already sent to the kitchen need a manager (can_void, or a manager's
// PIN) and a reason, and are audited; their ingredients stay used.
func (s *Service) VoidLine(ctx context.Context, userID, storeID, orderID, lineID string, in VoidInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) || !apperr.IsUUID(lineID) {
		return Order{}, apperr.ErrNotFound
	}
	reason, err := cleanText("reason", in.Reason, 200)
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
		var name, bid string
		var m, price int64
		err = tx.QueryRow(ctx, `SELECT l.kot_id IS NOT NULL, l.voided, l.name, l.quantity_milli, l.unit_price, o.business_id
			FROM restaurant_order_lines l JOIN restaurant_orders o ON o.id = l.order_id WHERE l.id = $1 AND l.order_id = $2`,
			lineID, orderID).Scan(&sent, &voided, &name, &m, &price, &bid)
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
			approver, err := s.biz.Approve(ctx, userID, storeID, CanVoid, in.ApprovalPin)
			if err != nil {
				return err
			}
			if reason == "" {
				return apperr.Invalidf("reason", "say why (the kitchen has already started on it)")
			}
			if err := s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, ApprovedBy: approver,
				Action: "restaurant.void_line", RefModule: ID, RefID: orderID, Amount: qty.Amount(price, m),
				Detail: fmt.Sprintf("%s × %v: %s", name, qty.FromMilli(m), reason)}); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_order_lines SET voided = true, void_reason = $2 WHERE id = $1`, lineID, reason); err != nil {
			return err
		}
		return s.recalc(ctx, tx, orderID)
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

type BillInput struct {
	DiscountBps int    `json:"discountBps"`
	ApprovalPin string `json:"approvalPin"` // a manager's PIN for a discount the caller can't give
}

// assignInvoice gives an order the outlet's next invoice number, once.
func assignInvoice(ctx context.Context, tx pgx.Tx, storeID, orderID string) error {
	var has bool
	if err := tx.QueryRow(ctx, `SELECT invoice_no IS NOT NULL FROM restaurant_orders WHERE id = $1`, orderID).Scan(&has); err != nil || has {
		return err
	}
	n, err := nextNumber(ctx, tx, storeID, "next_invoice_no")
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE restaurant_orders SET invoice_no = $2 WHERE id = $1`, orderID, n)
	return err
}

// Bill prints the bill and gives it an invoice number: everything must have gone to the kitchen. A discount needs
// the billing counter (can_settle); above the outlet's threshold, a manager (can_approve) or a manager's PIN. Both
// are audited.
func (s *Service) Bill(ctx context.Context, userID, storeID, orderID string, in BillInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	if in.DiscountBps < 0 || in.DiscountBps > 10000 {
		return Order{}, apperr.Invalidf("discountBps", "0–10000 basis points")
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
		var unsent, live, oldBps int
		var bid string
		if err := tx.QueryRow(ctx, `SELECT count(l.id) FILTER (WHERE l.kot_id IS NULL), count(l.id), max(o.discount_bps), max(o.business_id::text)
			FROM restaurant_orders o LEFT JOIN restaurant_order_lines l ON l.order_id = o.id AND NOT l.voided
			WHERE o.id = $1`, orderID).Scan(&unsent, &live, &oldBps, &bid); err != nil {
			return err
		}
		if live == 0 {
			return apperr.Invalidf("lines", "nothing to bill")
		}
		if unsent > 0 {
			return apperr.Invalidf("lines", "send the remaining items to the kitchen, or void them, first")
		}
		approver := ""
		if in.DiscountBps > 0 && in.DiscountBps != oldBps {
			if approver, err = s.biz.Approve(ctx, userID, storeID, CanSettle, in.ApprovalPin); err != nil {
				return err
			}
			st, err := s.settings(ctx, tx, storeID)
			if err != nil {
				return err
			}
			if in.DiscountBps > st.DiscountApprovalBps {
				if approver, err = s.biz.Approve(ctx, userID, storeID, authz.CanApprove, in.ApprovalPin); err != nil {
					return err
				}
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET status = 'billed', discount_bps = $2, billed_at = COALESCE(billed_at, now())
			WHERE id = $1`, orderID, in.DiscountBps); err != nil {
			return err
		}
		if err := s.recalc(ctx, tx, orderID); err != nil {
			return err
		}
		if in.DiscountBps != oldBps && (in.DiscountBps > 0 || oldBps > 0) {
			var discount int64
			if err := tx.QueryRow(ctx, `SELECT discount FROM restaurant_orders WHERE id = $1`, orderID).Scan(&discount); err != nil {
				return err
			}
			if err := s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, ApprovedBy: approver,
				Action: "restaurant.discount", RefModule: ID, RefID: orderID, Amount: discount,
				Detail: fmt.Sprintf("%s%% off the bill", bpsText(in.DiscountBps))}); err != nil {
				return err
			}
		}
		return assignInvoice(ctx, tx, storeID, orderID)
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

func bpsText(bps int) string {
	if bps%100 == 0 {
		return strconv.Itoa(bps / 100)
	}
	return fmt.Sprintf("%.2f", float64(bps)/100)
}

// ApprovalInput is a reason and, when the caller may not do it, a manager's PIN.
type ApprovalInput struct {
	Reason      string `json:"reason"`
	ApprovalPin string `json:"approvalPin"`
}

// Reopen takes a billed order back to open (to add or void items): a manager or a manager's PIN; audited. Not once
// payments were taken.
func (s *Service) Reopen(ctx context.Context, userID, storeID, orderID string, in ApprovalInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	reason, err := cleanText("reason", in.Reason, 200)
	if err != nil {
		return Order{}, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, _, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if status != "billed" {
			return apperr.Invalidf("status", "only billed orders reopen")
		}
		var paid, total int64
		var bid string
		if err := tx.QueryRow(ctx, `SELECT paid, total, business_id FROM restaurant_orders WHERE id = $1`, orderID).Scan(&paid, &total, &bid); err != nil {
			return err
		}
		if paid > 0 {
			return apperr.Invalidf("status", "payments were taken on this bill")
		}
		approver, err := s.biz.Approve(ctx, userID, storeID, CanVoid, in.ApprovalPin)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET status = 'open', billed_at = NULL, updated_at = now() WHERE id = $1`, orderID); err != nil {
			return err
		}
		return s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, ApprovedBy: approver,
			Action: "restaurant.reopen", RefModule: ID, RefID: orderID, Amount: total, Detail: reason})
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

type PaymentInput struct {
	ID        string `json:"id"`     // optional client UUID: the same payment sent again is taken once
	Method    string `json:"method"` // cash | card | upi | account | points | voucher | other
	Amount    int64  `json:"amount"` // towards the bill
	Tip       int64  `json:"tip"`    // on top, for the staff (not revenue)
	Reference string `json:"reference"`
	// VoucherCode is the gift voucher or store credit paid with (method voucher).
	VoucherCode string `json:"voucherCode"`
	// IntentID is a core payment intent (card terminal or UPI QR) that took this card/upi payment.
	IntentID string `json:"intentId"`
}

var payMethods = map[string]bool{"cash": true, "card": true, "upi": true, "account": true, "points": true, "voucher": true, "other": true}

// Pay takes a payment on a billed order (split payments add up). Once paid in full the order closes and the table
// is free; only cash can be overpaid (the rest is change). "account" puts it on the linked customer's credit,
// "points" redeems their loyalty points, "voucher" a gift voucher or store credit; card/upi with an intentId must
// match a terminal or QR payment that succeeded. When the order is paid, the customer earns points on what was paid
// in money, then (after the commit) gets the bill by message if they opted in, and a B2B bill is e-invoiced when
// that is on. Every payment goes to the caller's shift (409 when the outlet requires one and none is open).
func (s *Service) Pay(ctx context.Context, userID, storeID, orderID string, in PaymentInput) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanSettle, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	if !payMethods[in.Method] {
		return Order{}, apperr.Invalidf("method", "cash, card, upi, account, points, voucher or other")
	}
	if in.Amount <= 0 {
		return Order{}, apperr.Invalidf("amount", "more than 0")
	}
	if in.Tip < 0 {
		return Order{}, apperr.Invalidf("tip", "0 or more")
	}
	if in.Tip > 0 && (in.Method == "account" || in.Method == "points" || in.Method == "voucher") {
		return Order{}, apperr.Invalidf("tip", "tips are paid in money")
	}
	if in.ID != "" && !apperr.IsUUID(in.ID) {
		return Order{}, apperr.Invalidf("id", "a UUID")
	}
	if in.Method == "voucher" && strings.TrimSpace(in.VoucherCode) == "" {
		return Order{}, apperr.Invalidf("voucherCode", "the voucher's code")
	}
	if in.IntentID != "" && in.Method != "card" && in.Method != "upi" {
		return Order{}, apperr.Invalidf("intentId", "only card and UPI payments come from a terminal or QR")
	}
	ref, err := cleanText("reference", in.Reference, 100)
	if err != nil {
		return Order{}, err
	}
	if in.Method == "voucher" {
		ref = strings.ToUpper(strings.TrimSpace(in.VoucherCode))
	}
	var paidNow bool
	var bid, orderNo string
	var customerID *string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, _, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if in.ID != "" {
			var dup bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM restaurant_payments WHERE client_id = $1)`, in.ID).Scan(&dup); err != nil || dup {
				return err // taken already
			}
		}
		if status != "billed" {
			return apperr.Invalidf("status", "print the bill first")
		}
		var total, paid int64
		if err := tx.QueryRow(ctx, `SELECT o.total, o.paid, o.business_id, o.customer_id, COALESCE(st.code || '/' || lpad(o.invoice_no::text, 5, '0'), '')
			FROM restaurant_orders o JOIN stores st ON st.id = o.store_id WHERE o.id = $1`, orderID).
			Scan(&total, &paid, &bid, &customerID, &orderNo); err != nil {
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
		customer := ""
		if customerID != nil {
			customer = *customerID
		}
		switch in.Method {
		case "account":
			if customer == "" {
				return apperr.Invalidf("method", "choose the customer first to put the bill on their account")
			}
			if err := s.biz.ChargeCustomer(ctx, tx, bid, customer, business.Entry{StoreID: storeID, Amount: in.Amount,
				RefModule: ID, RefID: orderID, RefNo: orderNo, UserID: userID}); err != nil {
				return err
			}
		case "points":
			if _, err := s.biz.RedeemPoints(ctx, tx, bid, customer, in.Amount, business.PointsEntry{StoreID: storeID, UserID: userID,
				RefModule: ID, RefID: orderID, RefNo: orderNo}); err != nil {
				return err
			}
		case "voucher":
			if _, err := s.biz.RedeemVoucher(ctx, tx, bid, ref, in.Amount, business.VoucherUse{StoreID: storeID, UserID: userID,
				RefModule: ID, RefID: orderID, RefNo: orderNo}); err != nil {
				return err
			}
		}
		var intent *string
		if in.IntentID != "" {
			if err := s.biz.UsePaymentIntent(ctx, tx, storeID, in.IntentID, in.Method, in.Amount, ID+":"+orderID); err != nil {
				return err
			}
			v := strings.ToLower(in.IntentID)
			intent = &v
		}
		if err := s.biz.RecordPayment(ctx, tx, business.Payment{StoreID: storeID, UserID: userID, Kind: "sale", Method: in.Method,
			Amount: in.Amount - change, RefModule: ID, RefID: orderID}); err != nil {
			return err
		}
		if in.Tip > 0 {
			if err := s.biz.RecordPayment(ctx, tx, business.Payment{StoreID: storeID, UserID: userID, Kind: "pay_in", Method: in.Method,
				Amount: in.Tip, RefModule: ID, RefID: orderID, Note: "tip"}); err != nil {
				return err
			}
		}
		var clientID *string
		if in.ID != "" {
			v := strings.ToLower(in.ID)
			clientID = &v
		}
		if _, err := tx.Exec(ctx, `INSERT INTO restaurant_payments (order_id, method, amount, tip, change, reference, created_by, client_id, intent_id)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, orderID, in.Method, in.Amount, in.Tip, change, ref, userID, clientID, intent); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `UPDATE restaurant_orders SET paid = paid + $2, change = $3, tips = tips + $4,
			status = CASE WHEN paid + $2 >= total THEN 'paid' ELSE status END,
			closed_at = CASE WHEN paid + $2 >= total THEN now() ELSE closed_at END, updated_at = now() WHERE id = $1
			RETURNING status = 'paid'`, orderID, in.Amount, change, in.Tip).Scan(&paidNow); err != nil {
			return err
		}
		if !paidNow || customer == "" {
			return nil
		}
		// Points are earned on what was paid in money, not with points or vouchers.
		var spend int64
		if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(amount - change), 0) FROM restaurant_payments WHERE order_id = $1
			AND method NOT IN ('points', 'voucher')`, orderID).Scan(&spend); err != nil {
			return err
		}
		earned, err := s.biz.EarnPoints(ctx, tx, bid, customer, spend, business.PointsEntry{StoreID: storeID, UserID: userID,
			RefModule: ID, RefID: orderID, RefNo: orderNo})
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE restaurant_orders SET points_earned = $2 WHERE id = $1`, orderID, earned)
		return err
	})
	if err != nil {
		return Order{}, err
	}
	if paidNow {
		s.afterPaid(ctx, userID, storeID, bid, orderID, orderNo, customerID)
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

// afterPaid runs the outside calls of a paid order: the bill by message (automatic bills on, customer opted in) and
// the e-invoice of a B2B bill (when e-invoicing is on). Failures are logged: the order is paid either way, and the
// till can send or register again.
func (s *Service) afterPaid(ctx context.Context, userID, storeID, businessID, orderID, orderNo string, customerID *string) {
	if customerID != nil {
		var total int64
		if err := s.pool.QueryRow(ctx, `SELECT total FROM restaurant_orders WHERE id = $1`, orderID).Scan(&total); err == nil {
			if _, err := s.biz.SendReceipt(ctx, business.ReceiptMessage{StoreID: storeID, UserID: userID, CustomerID: *customerID,
				RefModule: ID, RefID: orderID, RefNo: orderNo, Total: total, Auto: true}); err != nil {
				slog.Warn("restaurant bill message", "order", orderID, "err", err)
			}
		}
	}
	doc, err := s.document(ctx, businessID, orderID)
	if err == nil {
		_, err = s.biz.RegisterEInvoice(ctx, storeID, userID, doc)
	}
	if err != nil {
		slog.Warn("restaurant e-invoice", "order", orderID, "err", err)
	}
}

// Cancel cancels an order that hasn't been paid: a manager (can_void) or a manager's PIN, with a reason; audited.
// Tickets the kitchen hasn't started give their ingredients back; anything already cooking or cooked stays used.
func (s *Service) Cancel(ctx context.Context, userID, storeID, orderID string, in ApprovalInput) (Order, error) {
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	reason, err := cleanText("reason", in.Reason, 200)
	if err != nil {
		return Order{}, err
	}
	approver, err := s.biz.Approve(ctx, userID, storeID, CanVoid, in.ApprovalPin)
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
		var paid, total int64
		var bid string
		if err := tx.QueryRow(ctx, `SELECT paid, total, business_id FROM restaurant_orders WHERE id = $1`, orderID).Scan(&paid, &total, &bid); err != nil {
			return err
		}
		if paid > 0 {
			return apperr.Invalidf("status", "payments were taken on this bill")
		}
		if err := cancelOrder(ctx, tx, storeID, orderID, userID, reason); err != nil {
			return err
		}
		return s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, ApprovedBy: approver,
			Action: "restaurant.cancel", RefModule: ID, RefID: orderID, Amount: total, Detail: reason})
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

// SetCustomer links a core customer to a running order ("" unlinks): their tax ID makes the bill B2B and their
// region sets the place of supply (another region: inter-region tax).
func (s *Service) SetCustomer(ctx context.Context, userID, storeID, orderID, customerID string) (Order, error) {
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
		if typ == "online" || (status != "open" && status != "billed") {
			return apperr.Invalidf("status", "only running orders change customer")
		}
		var paid int64
		var bid string
		if err := tx.QueryRow(ctx, `SELECT paid, business_id FROM restaurant_orders WHERE id = $1`, orderID).Scan(&paid, &bid); err != nil {
			return err
		}
		if paid > 0 {
			return apperr.Invalidf("status", "payments were taken on this bill")
		}
		if customerID == "" {
			_, err = tx.Exec(ctx, `UPDATE restaurant_orders SET customer_id = NULL, updated_at = now() WHERE id = $1`, orderID)
		} else {
			c, err := s.biz.CustomerForSale(ctx, tx, bid, customerID)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET customer_id = $2, customer_name = $3,
				customer_phone = CASE WHEN $4 = '' THEN customer_phone ELSE $4 END,
				customer_address = CASE WHEN $5 = '' THEN customer_address ELSE $5 END, updated_at = now() WHERE id = $1`,
				orderID, c.ID, c.Name, c.Phone, c.Address); err != nil {
				return err
			}
		}
		if err != nil {
			return err
		}
		return s.recalc(ctx, tx, orderID)
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

// SetServiceCharge changes an order's service charge (0 takes it off; the customer may decline it). The billing
// counter; audited.
func (s *Service) SetServiceCharge(ctx context.Context, userID, storeID, orderID string, bps int) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanSettle, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	if bps < 0 || bps > 5000 {
		return Order{}, apperr.Invalidf("bps", "0–50%")
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, typ, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if typ == "online" || (status != "open" && status != "billed") {
			return apperr.Invalidf("status", "only running orders change")
		}
		var paid int64
		var old int
		var bid string
		var rate []byte
		if err := tx.QueryRow(ctx, `SELECT paid, service_charge_bps, business_id, service_charge_rate FROM restaurant_orders WHERE id = $1`, orderID).
			Scan(&paid, &old, &bid, &rate); err != nil {
			return err
		}
		if paid > 0 {
			return apperr.Invalidf("status", "payments were taken on this bill")
		}
		if old == bps {
			return nil
		}
		if rate == nil && bps > 0 {
			if _, rate, err = s.serviceCharge(ctx, tx, bid, storeID, typ); err != nil {
				return err
			}
			if rate == nil { // the outlet's service charge rate applies to any type when set by hand
				st, err := s.settings(ctx, tx, storeID)
				if err != nil {
					return err
				}
				if r, ok, err := s.biz.TaxRate(ctx, tx, bid, st.ServiceChargeTaxRateID); err != nil {
					return err
				} else if ok {
					rate, _ = json.Marshal(r)
				}
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET service_charge_bps = $2, service_charge_rate = $3, updated_at = now()
			WHERE id = $1`, orderID, bps, rate); err != nil {
			return err
		}
		if err := s.recalc(ctx, tx, orderID); err != nil {
			return err
		}
		return s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, Action: "restaurant.service_charge",
			RefModule: ID, RefID: orderID, Detail: fmt.Sprintf("service charge %s%% → %s%%", bpsText(old), bpsText(bps))})
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}

// InvoiceSeller is who the bill is from.
type InvoiceSeller struct {
	Name        string `json:"name"`
	LegalName   string `json:"legalName"`
	TaxID       string `json:"taxId"`
	TaxIDLabel  string `json:"taxIdLabel"` // GSTIN, VAT No…
	Region      string `json:"region"`
	Address     string `json:"address"`
	FoodLicence string `json:"foodLicence"` // FSSAI licence in India
	StoreName   string `json:"storeName"`
	Currency    string `json:"currency"`
}

type Invoice struct {
	Order  Order         `json:"order"`
	Seller InvoiceSeller `json:"seller"`
	// EInvoice is the order's e-invoice (IRN and signed QR for India B2B, ZATCA QR), null when none.
	EInvoice *business.EInvoice `json:"eInvoice"`
}

// Invoice is an order with its seller's details, for printing the bill.
func (s *Service) Invoice(ctx context.Context, userID, storeID, orderID string) (Invoice, error) {
	o, err := s.Order(ctx, userID, storeID, orderID)
	if err != nil {
		return Invoice{}, err
	}
	se, err := s.biz.Seller(ctx, s.pool, storeID)
	if err != nil {
		return Invoice{}, err
	}
	e, err := s.biz.EInvoiceFor(ctx, s.pool, se.ID, ID, o.ID)
	if err != nil {
		return Invoice{}, err
	}
	return Invoice{Order: o, EInvoice: e, Seller: InvoiceSeller{Name: se.Name, LegalName: se.LegalName, TaxID: se.TaxID,
		TaxIDLabel: se.TaxIDLabel, Region: se.Region, Address: se.Address, FoodLicence: se.FoodLicence, StoreName: se.StoreName,
		Currency: se.Currency}}, nil
}
