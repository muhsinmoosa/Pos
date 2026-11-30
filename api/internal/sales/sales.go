// Package sales records till sales and refunds, and builds the daily report.
//
// Sales and refunds carry IDs made by the till, so a till that lost its connection can resend safely: the same
// ID returns the first result. Prices come from the server (store price, else product price); the till's totals
// are only an estimate. Stock may go negative: the till never refuses a sale for stock.
package sales

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

type Service struct {
	pool *pgxpool.Pool
	biz  *business.Service
	now  func() time.Time
}

func NewService(pool *pgxpool.Pool, biz *business.Service) *Service {
	return &Service{pool: pool, biz: biz, now: time.Now}
}

type LineInput struct {
	ProductID string  `json:"productId"`
	Quantity  float64 `json:"quantity"`
	Discount  int64   `json:"discount"`
}

type PaymentInput struct {
	Method    string `json:"method"`
	Amount    int64  `json:"amount"`
	Reference string `json:"reference"`
}

type Input struct {
	ID            string         `json:"id"`
	Lines         []LineInput    `json:"lines"`
	Payments      []PaymentInput `json:"payments"`
	CustomerName  string         `json:"customerName"`
	CustomerPhone string         `json:"customerPhone"`
	Note          string         `json:"note"`
	OccurredAt    *time.Time     `json:"occurredAt"`
}

var methods = map[string]bool{"cash": true, "card": true, "upi": true, "other": true}

const (
	maxLines        = 500
	maxOfflineDelay = 30 * 24 * time.Hour
)

// Line is one computed sale line.
type Line struct {
	ID               string  `json:"id"`
	ProductID        string  `json:"productId"`
	Name             string  `json:"name"`
	SKU              string  `json:"sku"`
	Barcode          string  `json:"barcode"`
	Unit             string  `json:"unit"`
	Quantity         float64 `json:"quantity"`
	UnitPrice        int64   `json:"unitPrice"`
	Discount         int64   `json:"discount"`
	TaxRateBps       int     `json:"taxRateBps"`
	Tax              int64   `json:"tax"`
	Total            int64   `json:"total"`
	RefundedQuantity float64 `json:"refundedQuantity"`

	qtyMilli      int64
	refundedMilli int64
	gross         int64
}

type Payment struct {
	Method    string `json:"method"`
	Amount    int64  `json:"amount"`
	Reference string `json:"reference"`
}

type RefundLine struct {
	LineID   string  `json:"lineId"`
	Quantity float64 `json:"quantity"`
	Amount   int64   `json:"amount"`
}

type Refund struct {
	ID        string       `json:"id"`
	SaleID    string       `json:"saleId"`
	Amount    int64        `json:"amount"`
	Tax       int64        `json:"tax"`
	Method    string       `json:"method"`
	Reason    string       `json:"reason"`
	Lines     []RefundLine `json:"lines"`
	UserID    string       `json:"userId"`
	CreatedAt time.Time    `json:"createdAt"`
}

type Sale struct {
	ID            string    `json:"id"`
	StoreID       string    `json:"storeId"`
	Number        int64     `json:"number"`
	ReceiptNo     string    `json:"receiptNo"`
	Status        string    `json:"status"`
	OccurredAt    time.Time `json:"occurredAt"`
	CreatedAt     time.Time `json:"createdAt"`
	CashierID     string    `json:"cashierId"`
	CashierName   string    `json:"cashierName"`
	CustomerName  string    `json:"customerName"`
	CustomerPhone string    `json:"customerPhone"`
	Note          string    `json:"note"`
	Lines         []Line    `json:"lines"`
	Subtotal      int64     `json:"subtotal"`
	Discount      int64     `json:"discount"`
	Tax           int64     `json:"tax"`
	Total         int64     `json:"total"`
	Paid          int64     `json:"paid"`
	Change        int64     `json:"change"`
	Payments      []Payment `json:"payments"`
	Refunded      int64     `json:"refunded"`
	Refunds       []Refund  `json:"refunds"`
}

func status(total, refunded int64) string {
	switch {
	case refunded <= 0:
		return "completed"
	case refunded >= total:
		return "refunded"
	default:
		return "partially_refunded"
	}
}

// LineTax works out a line's tax and total from its amount after discount. With tax-inclusive prices the tax is
// taken out of the amount; otherwise it is added on top.
func LineTax(net int64, rateBps int, pricesIncludeTax bool) (tax, total int64) {
	if pricesIncludeTax {
		return qty.DivRound(net*int64(rateBps), 10000+int64(rateBps)), net
	}
	tax = qty.DivRound(net*int64(rateBps), 10000)
	return tax, net + tax
}

func (in *Input) validate(now time.Time) error {
	if !apperr.IsUUID(in.ID) {
		return apperr.Invalidf("id", "a UUID made by the till")
	}
	in.ID = strings.ToLower(in.ID)
	if len(in.Lines) == 0 || len(in.Lines) > maxLines {
		return apperr.Invalidf("lines", fmt.Sprintf("1–%d lines", maxLines))
	}
	for i, l := range in.Lines {
		f := fmt.Sprintf("lines[%d]", i)
		if !apperr.IsUUID(l.ProductID) {
			return apperr.Invalidf(f+".productId", "unknown product")
		}
		if m, ok := qty.ToMilli(l.Quantity); !ok || m <= 0 {
			return apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
		}
		if l.Discount < 0 {
			return apperr.Invalidf(f+".discount", "0 or more")
		}
	}
	if len(in.Payments) == 0 || len(in.Payments) > 10 {
		return apperr.Invalidf("payments", "1–10 payments")
	}
	for i, p := range in.Payments {
		if !methods[p.Method] {
			return apperr.Invalidf(fmt.Sprintf("payments[%d].method", i), "cash, card, upi or other")
		}
		if p.Amount <= 0 {
			return apperr.Invalidf(fmt.Sprintf("payments[%d].amount", i), "more than 0")
		}
		if utf8.RuneCountInString(p.Reference) > 100 {
			return apperr.Invalidf(fmt.Sprintf("payments[%d].reference", i), "too long")
		}
	}
	in.CustomerName, in.CustomerPhone, in.Note = strings.TrimSpace(in.CustomerName), strings.TrimSpace(in.CustomerPhone), strings.TrimSpace(in.Note)
	if utf8.RuneCountInString(in.CustomerName) > 120 || utf8.RuneCountInString(in.CustomerPhone) > 40 || utf8.RuneCountInString(in.Note) > 500 {
		return apperr.Invalidf("note", "too long")
	}
	if in.OccurredAt == nil {
		in.OccurredAt = &now
	} else if in.OccurredAt.After(now.Add(5*time.Minute)) || in.OccurredAt.Before(now.Add(-maxOfflineDelay)) {
		return apperr.Invalidf("occurredAt", "within the last 30 days")
	}
	return nil
}

// Create records a sale. created is false when the till resent a sale that already exists.
func (s *Service) Create(ctx context.Context, userID, storeID string, in Input) (sale Sale, created bool, err error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanSell, storeID); err != nil {
		return Sale{}, false, err
	}
	if err := in.validate(s.now()); err != nil {
		return Sale{}, false, err
	}
	if existing, err := s.get(ctx, in.ID); err == nil {
		if existing.StoreID != storeID {
			return Sale{}, false, &apperr.Conflict{Field: "id", Message: "this sale ID is used by another store"}
		}
		return existing, false, nil
	} else if !errors.Is(err, apperr.ErrNotFound) {
		return Sale{}, false, err
	}

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Numbering locks the store row, so sales in one store are numbered one at a time.
		var businessID string
		var number int64
		if err := tx.QueryRow(ctx, `UPDATE stores SET next_sale_no = next_sale_no + 1 WHERE id = $1
			RETURNING business_id, next_sale_no - 1`, storeID).Scan(&businessID, &number); err != nil {
			return err
		}
		settings, err := s.biz.Settings(ctx, tx, businessID)
		if err != nil {
			return err
		}
		lines, err := priceLines(ctx, tx, businessID, storeID, in.Lines, settings.PricesIncludeTax)
		if err != nil {
			return err
		}
		var subtotal, discount, tax, total, paid, cash int64
		for _, l := range lines {
			subtotal += l.gross
			discount += l.Discount
			tax += l.Tax
			total += l.Total
		}
		for _, p := range in.Payments {
			paid += p.Amount
			if p.Method == "cash" {
				cash += p.Amount
			}
		}
		if paid < total {
			return apperr.Invalidf("payments", fmt.Sprintf("paid %d is less than the total %d", paid, total))
		}
		change := paid - total
		if change > cash {
			return apperr.Invalidf("payments", "only cash can be overpaid (change is given in cash)")
		}
		_, err = tx.Exec(ctx, `INSERT INTO sales (id, store_id, number, cashier_id, customer_name, customer_phone, note,
			subtotal, discount, tax, total, paid, change, occurred_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
			in.ID, storeID, number, userID, in.CustomerName, in.CustomerPhone, in.Note,
			subtotal, discount, tax, total, paid, change, *in.OccurredAt)
		if err != nil {
			return err
		}
		for i, l := range lines {
			if _, err := tx.Exec(ctx, `INSERT INTO sale_lines (sale_id, position, product_id, name, sku, barcode, unit,
				quantity_milli, unit_price, discount, tax_rate_bps, tax, total)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
				in.ID, i, l.ProductID, l.Name, l.SKU, l.Barcode, l.Unit, l.qtyMilli, l.UnitPrice, l.Discount, l.TaxRateBps, l.Tax, l.Total); err != nil {
				return err
			}
		}
		for i, p := range in.Payments {
			if _, err := tx.Exec(ctx, `INSERT INTO sale_payments (sale_id, position, method, amount, reference) VALUES ($1, $2, $3, $4, $5)`,
				in.ID, i, p.Method, p.Amount, strings.TrimSpace(p.Reference)); err != nil {
				return err
			}
		}
		// Stock: one movement per product (a product may be on several lines).
		perProduct := map[string]int64{}
		var order []string
		for _, l := range lines {
			if _, ok := perProduct[l.ProductID]; !ok {
				order = append(order, l.ProductID)
			}
			perProduct[l.ProductID] += l.qtyMilli
		}
		for _, pid := range order {
			if err := moveStock(ctx, tx, storeID, businessID, pid, -perProduct[pid], "sale", in.ID, userID); err != nil {
				return err
			}
		}
		return nil
	})
	if pk, ok := apperr.UniqueViolation(err); ok && pk == "sales_pkey" {
		// The same sale arrived twice at once; the other request won.
		existing, gerr := s.get(ctx, in.ID)
		if gerr == nil && existing.StoreID == storeID {
			return existing, false, nil
		}
		return Sale{}, false, &apperr.Conflict{Field: "id", Message: "this sale ID is already used"}
	}
	if err != nil {
		return Sale{}, false, err
	}
	sale, err = s.get(ctx, in.ID)
	return sale, true, err
}

// priceLines loads the products and computes each line with the store's prices.
func priceLines(ctx context.Context, tx pgx.Tx, businessID, storeID string, in []LineInput, includeTax bool) ([]Line, error) {
	ids := make([]string, 0, len(in))
	for _, l := range in {
		ids = append(ids, l.ProductID)
	}
	rows, err := tx.Query(ctx, `SELECT p.id, p.name, p.sku, p.barcode, p.unit, COALESCE(i.price_override, p.price), p.tax_rate_bps
		FROM products p LEFT JOIN inventory i ON i.store_id = $2 AND i.product_id = p.id
		WHERE p.business_id = $1 AND p.id = ANY($3::uuid[])`, businessID, storeID, ids)
	if err != nil {
		return nil, err
	}
	products := map[string]Line{}
	for rows.Next() {
		var l Line
		if err := rows.Scan(&l.ProductID, &l.Name, &l.SKU, &l.Barcode, &l.Unit, &l.UnitPrice, &l.TaxRateBps); err != nil {
			rows.Close()
			return nil, err
		}
		products[l.ProductID] = l
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]Line, 0, len(in))
	for i, li := range in {
		l, ok := products[strings.ToLower(li.ProductID)]
		if !ok {
			return nil, apperr.Invalidf(fmt.Sprintf("lines[%d].productId", i), "unknown product")
		}
		l.qtyMilli, _ = qty.ToMilli(li.Quantity)
		l.Quantity = qty.FromMilli(l.qtyMilli)
		l.gross = qty.Amount(l.UnitPrice, l.qtyMilli)
		if li.Discount > l.gross {
			return nil, apperr.Invalidf(fmt.Sprintf("lines[%d].discount", i), "more than the line amount")
		}
		l.Discount = li.Discount
		l.Tax, l.Total = LineTax(l.gross-l.Discount, l.TaxRateBps, includeTax)
		out = append(out, l)
	}
	return out, nil
}

func moveStock(ctx context.Context, tx pgx.Tx, storeID, businessID, productID string, change int64, reason, saleID, userID string) error {
	if _, err := tx.Exec(ctx, `INSERT INTO inventory (store_id, product_id, business_id, quantity_milli) VALUES ($1, $2, $3, $4)
		ON CONFLICT (store_id, product_id) DO UPDATE SET quantity_milli = inventory.quantity_milli + EXCLUDED.quantity_milli, updated_at = now()`,
		storeID, productID, businessID, change); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO stock_movements (store_id, product_id, change_milli, reason, sale_id, user_id)
		VALUES ($1, $2, $3, $4, $5, $6)`, storeID, productID, change, reason, saleID, userID)
	return err
}

// Get returns one sale of a store.
func (s *Service) Get(ctx context.Context, userID, storeID, id string) (Sale, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return Sale{}, err
	}
	if !apperr.IsUUID(id) {
		return Sale{}, apperr.ErrNotFound
	}
	sale, err := s.get(ctx, strings.ToLower(id))
	if err == nil && sale.StoreID != storeID {
		return Sale{}, apperr.ErrNotFound
	}
	return sale, err
}

const saleSelect = `SELECT s.id, s.store_id, s.number, st.code, s.occurred_at, s.created_at, s.cashier_id, u.name, u.email,
	s.customer_name, s.customer_phone, s.note, s.subtotal, s.discount, s.tax, s.total, s.paid, s.change, s.refunded
	FROM sales s JOIN stores st ON st.id = s.store_id JOIN users u ON u.id = s.cashier_id`

func scanSale(row pgx.Row) (Sale, error) {
	var x Sale
	var code, email string
	err := row.Scan(&x.ID, &x.StoreID, &x.Number, &code, &x.OccurredAt, &x.CreatedAt, &x.CashierID, &x.CashierName, &email,
		&x.CustomerName, &x.CustomerPhone, &x.Note, &x.Subtotal, &x.Discount, &x.Tax, &x.Total, &x.Paid, &x.Change, &x.Refunded)
	if x.CashierName == "" {
		x.CashierName = email
	}
	x.ReceiptNo = fmt.Sprintf("%s-%06d", code, x.Number)
	x.Status = status(x.Total, x.Refunded)
	return x, err
}

func (s *Service) get(ctx context.Context, id string) (Sale, error) {
	sale, err := scanSale(s.pool.QueryRow(ctx, saleSelect+` WHERE s.id = $1`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return sale, apperr.ErrNotFound
	}
	if err != nil {
		return sale, err
	}
	list := []Sale{sale}
	if err := s.loadDetails(ctx, list); err != nil {
		return sale, err
	}
	return list[0], nil
}

// loadDetails fills lines, payments and refunds for a page of sales.
func (s *Service) loadDetails(ctx context.Context, list []Sale) error {
	if len(list) == 0 {
		return nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID] = i
		ids[i] = list[i].ID
		list[i].Lines, list[i].Payments, list[i].Refunds = []Line{}, []Payment{}, []Refund{}
	}
	rows, err := s.pool.Query(ctx, `SELECT sale_id, id, product_id, name, sku, barcode, unit, quantity_milli, unit_price, discount,
		tax_rate_bps, tax, total, refunded_quantity_milli FROM sale_lines WHERE sale_id = ANY($1::uuid[]) ORDER BY sale_id, position`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var sid string
		var l Line
		if err := rows.Scan(&sid, &l.ID, &l.ProductID, &l.Name, &l.SKU, &l.Barcode, &l.Unit, &l.qtyMilli, &l.UnitPrice, &l.Discount,
			&l.TaxRateBps, &l.Tax, &l.Total, &l.refundedMilli); err != nil {
			rows.Close()
			return err
		}
		l.Quantity, l.RefundedQuantity = qty.FromMilli(l.qtyMilli), qty.FromMilli(l.refundedMilli)
		list[idx[sid]].Lines = append(list[idx[sid]].Lines, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = s.pool.Query(ctx, `SELECT sale_id, method, amount, reference FROM sale_payments WHERE sale_id = ANY($1::uuid[])
		ORDER BY sale_id, position`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var sid string
		var p Payment
		if err := rows.Scan(&sid, &p.Method, &p.Amount, &p.Reference); err != nil {
			rows.Close()
			return err
		}
		list[idx[sid]].Payments = append(list[idx[sid]].Payments, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = s.pool.Query(ctx, `SELECT r.sale_id, r.id, r.amount, r.tax, r.method, r.reason, r.user_id, r.created_at,
		COALESCE(json_agg(json_build_object('lineId', rl.line_id, 'quantity', rl.quantity_milli / 1000.0, 'amount', rl.amount)
			ORDER BY rl.line_id) FILTER (WHERE rl.line_id IS NOT NULL), '[]')
		FROM refunds r LEFT JOIN refund_lines rl ON rl.refund_id = r.id
		WHERE r.sale_id = ANY($1::uuid[]) GROUP BY r.id ORDER BY r.created_at`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var r Refund
		if err := rows.Scan(&r.SaleID, &r.ID, &r.Amount, &r.Tax, &r.Method, &r.Reason, &r.UserID, &r.CreatedAt, &r.Lines); err != nil {
			return err
		}
		list[idx[r.SaleID]].Refunds = append(list[idx[r.SaleID]].Refunds, r)
	}
	return rows.Err()
}

type ListQuery struct {
	From, To *time.Time
	// Dates (YYYY-MM-DD) in the store's time zone, both inclusive; used when From/To are nil.
	FromDate, ToDate string
	Q                string
	Limit, Offset    int
}

// List returns a store's sales, newest first. Cashiers see all sales of their store (for reprints and lookups).
func (s *Service) List(ctx context.Context, userID, storeID string, q ListQuery) ([]Sale, int, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return nil, 0, err
	}
	if q.FromDate != "" || q.ToDate != "" {
		tz, err := s.storeTZ(ctx, storeID)
		if err != nil {
			return nil, 0, err
		}
		if q.From == nil && q.FromDate != "" {
			t, _ := time.ParseInLocation("2006-01-02", q.FromDate, tz)
			q.From = &t
		}
		if q.To == nil && q.ToDate != "" {
			t, _ := time.ParseInLocation("2006-01-02", q.ToDate, tz)
			t = t.AddDate(0, 0, 1) // inclusive: up to the end of that day
			q.To = &t
		}
	}
	args := []any{storeID}
	where := ` WHERE s.store_id = $1`
	if q.From != nil {
		args = append(args, *q.From)
		where += fmt.Sprintf(` AND s.occurred_at >= $%d`, len(args))
	}
	if q.To != nil {
		args = append(args, *q.To)
		where += fmt.Sprintf(` AND s.occurred_at < $%d`, len(args))
	}
	if t := strings.TrimSpace(q.Q); t != "" {
		args = append(args, "%"+strings.ToLower(t)+"%")
		n := len(args)
		where += fmt.Sprintf(` AND (lower(st.code || '-' || lpad(s.number::text, 6, '0')) LIKE $%d OR lower(s.customer_name) LIKE $%d
			OR s.customer_phone LIKE $%d)`, n, n, n)
	}
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM sales s JOIN stores st ON st.id = s.store_id`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, saleSelect+where+fmt.Sprintf(` ORDER BY s.occurred_at DESC, s.number DESC LIMIT $%d OFFSET $%d`,
		len(args)-1, len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	out := []Sale{}
	for rows.Next() {
		sale, err := scanSale(rows)
		if err != nil {
			rows.Close()
			return nil, 0, err
		}
		out = append(out, sale)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	return out, total, s.loadDetails(ctx, out)
}

func (s *Service) storeTZ(ctx context.Context, storeID string) (*time.Location, error) {
	var name string
	if err := s.pool.QueryRow(ctx, `SELECT timezone FROM stores WHERE id = $1`, storeID).Scan(&name); err != nil {
		return nil, err
	}
	tz, err := time.LoadLocation(name)
	if err != nil {
		return time.UTC, nil
	}
	return tz, nil
}
