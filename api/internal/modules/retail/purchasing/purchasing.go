// Package purchasing buys stock from the core's suppliers: purchase orders, goods received notes (the supplier's
// bill: stock in, batches, landed cost, the bill posted to what we owe), purchase returns (debit notes) and
// reorder suggestions. Everything needs the core's store permission can_purchase.
//
// Supplier bills are taken as tax-exclusive (cost before tax, tax on top). Landed cost per unit received is the
// taxable value plus its share of the bill's charges (freight…), over the billed and free units; it becomes the
// product's cost and the batch's cost.
package purchasing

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
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/stock"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

type Service struct {
	pool *pgxpool.Pool
	biz  *business.Service
	now  func() time.Time
}

func NewService(pool *pgxpool.Pool, biz *business.Service) *Service {
	return &Service{pool: pool, biz: biz, now: time.Now}
}

func (s *Service) require(ctx context.Context, userID, storeID string) (string, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return "", err
	}
	return s.biz.StoreBusiness(ctx, storeID)
}

func parseDate(field string, v *string) (*time.Time, error) {
	if v == nil || *v == "" {
		return nil, nil
	}
	t, err := time.Parse("2006-01-02", *v)
	if err != nil {
		return nil, apperr.Invalidf(field, "YYYY-MM-DD")
	}
	return &t, nil
}

// Purchase orders ------------------------------------------------------------------------------------------

type POLine struct {
	ProductID string  `json:"productId"`
	Name      string  `json:"name"`
	Unit      string  `json:"unit"`
	Quantity  float64 `json:"quantity"`
	Cost      int64   `json:"cost"`
	Received  float64 `json:"received"`
}

type PurchaseOrder struct {
	ID           string    `json:"id"`
	StoreID      string    `json:"storeId"`
	Number       int64     `json:"number"`
	PONo         string    `json:"poNo"`
	SupplierID   string    `json:"supplierId"`
	SupplierName string    `json:"supplierName"`
	Status       string    `json:"status"` // draft | sent | partly_received | received | cancelled
	ExpectedOn   *string   `json:"expectedOn"`
	Note         string    `json:"note"`
	Total        int64     `json:"total"` // at the ordered cost, before tax
	CreatedBy    string    `json:"createdBy"`
	CreatedAt    time.Time `json:"createdAt"`
	Lines        []POLine  `json:"lines"`
}

type POInput struct {
	SupplierID string  `json:"supplierId"`
	ExpectedOn *string `json:"expectedOn"`
	Note       string  `json:"note"`
	Status     string  `json:"status"` // draft (default) or sent
	Lines      []struct {
		ProductID string  `json:"productId"`
		Quantity  float64 `json:"quantity"`
		Cost      *int64  `json:"cost"` // default: the product's cost
	} `json:"lines"`
}

const poSelect = `SELECT o.id, o.store_id, o.number, st.code, o.supplier_id, su.name, o.status, to_char(o.expected_on, 'YYYY-MM-DD'), o.note,
	o.total, o.created_by, o.created_at FROM retail_purchase_orders o JOIN stores st ON st.id = o.store_id JOIN suppliers su ON su.id = o.supplier_id`

func scanPO(row pgx.Row) (PurchaseOrder, error) {
	var o PurchaseOrder
	var code string
	err := row.Scan(&o.ID, &o.StoreID, &o.Number, &code, &o.SupplierID, &o.SupplierName, &o.Status, &o.ExpectedOn, &o.Note, &o.Total,
		&o.CreatedBy, &o.CreatedAt)
	o.PONo = fmt.Sprintf("%s-PO%06d", code, o.Number)
	return o, err
}

func (s *Service) po(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, storeID, id string) (PurchaseOrder, error) {
	if !apperr.IsUUID(id) {
		return PurchaseOrder{}, apperr.ErrNotFound
	}
	o, err := scanPO(q.QueryRow(ctx, poSelect+` WHERE o.id = $1 AND o.store_id = $2`, id, storeID))
	if errors.Is(err, pgx.ErrNoRows) {
		return o, apperr.ErrNotFound
	}
	if err != nil {
		return o, err
	}
	rows, err := q.Query(ctx, `SELECT l.product_id, p.name, p.unit, l.quantity_milli, l.cost, l.received_milli
		FROM retail_purchase_order_lines l JOIN retail_products p ON p.id = l.product_id WHERE l.po_id = $1 ORDER BY l.position`, id)
	if err != nil {
		return o, err
	}
	defer rows.Close()
	o.Lines = []POLine{}
	for rows.Next() {
		var l POLine
		var q, r int64
		if err := rows.Scan(&l.ProductID, &l.Name, &l.Unit, &q, &l.Cost, &r); err != nil {
			return o, err
		}
		l.Quantity, l.Received = qty.FromMilli(q), qty.FromMilli(r)
		o.Lines = append(o.Lines, l)
	}
	return o, rows.Err()
}

func (s *Service) PurchaseOrders(ctx context.Context, userID, storeID, status string) ([]PurchaseOrder, error) {
	if _, err := s.require(ctx, userID, storeID); err != nil {
		return nil, err
	}
	args := []any{storeID}
	where := ` WHERE o.store_id = $1`
	if status == "open" {
		where += ` AND o.status IN ('draft', 'sent', 'partly_received')`
	} else if status != "" {
		args = append(args, status)
		where += ` AND o.status = $2`
	}
	rows, err := s.pool.Query(ctx, poSelect+where+` ORDER BY o.created_at DESC LIMIT 200`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PurchaseOrder{}
	for rows.Next() {
		o, err := scanPO(rows)
		if err != nil {
			return nil, err
		}
		o.Lines = []POLine{}
		out = append(out, o)
	}
	return out, rows.Err()
}

func (s *Service) GetPurchaseOrder(ctx context.Context, userID, storeID, id string) (PurchaseOrder, error) {
	if _, err := s.require(ctx, userID, storeID); err != nil {
		return PurchaseOrder{}, err
	}
	return s.po(ctx, s.pool, storeID, id)
}

// SavePurchaseOrder creates an order (id "") or replaces a draft's supplier, lines and dates.
func (s *Service) SavePurchaseOrder(ctx context.Context, userID, storeID, id string, in POInput) (PurchaseOrder, error) {
	businessID, err := s.require(ctx, userID, storeID)
	if err != nil {
		return PurchaseOrder{}, err
	}
	expected, err := parseDate("expectedOn", in.ExpectedOn)
	if err != nil {
		return PurchaseOrder{}, err
	}
	in.Note = strings.TrimSpace(in.Note)
	if utf8.RuneCountInString(in.Note) > 500 {
		return PurchaseOrder{}, apperr.Invalidf("note", "too long")
	}
	if in.Status == "" {
		in.Status = "draft"
	}
	if in.Status != "draft" && in.Status != "sent" {
		return PurchaseOrder{}, apperr.Invalidf("status", "draft or sent")
	}
	if len(in.Lines) == 0 || len(in.Lines) > 500 {
		return PurchaseOrder{}, apperr.Invalidf("lines", "1–500 products")
	}
	if id != "" && !apperr.IsUUID(id) {
		return PurchaseOrder{}, apperr.ErrNotFound
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := s.biz.SupplierForPurchase(ctx, tx, businessID, in.SupplierID); err != nil {
			return err
		}
		if id == "" {
			n, err := stock.Next(ctx, tx, storeID, "po")
			if err != nil {
				return err
			}
			if err := tx.QueryRow(ctx, `INSERT INTO retail_purchase_orders (business_id, store_id, supplier_id, number, status, expected_on, note, created_by)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`, businessID, storeID, in.SupplierID, n, in.Status, expected, in.Note, userID).Scan(&id); err != nil {
				return err
			}
		} else {
			var status string
			err := tx.QueryRow(ctx, `SELECT status FROM retail_purchase_orders WHERE id = $1 AND store_id = $2 FOR UPDATE`, id, storeID).Scan(&status)
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.ErrNotFound
			}
			if err != nil {
				return err
			}
			if status != "draft" {
				return &apperr.Conflict{Field: "status", Message: "only drafts can be edited"}
			}
			if _, err := tx.Exec(ctx, `UPDATE retail_purchase_orders SET supplier_id = $2, status = $3, expected_on = $4, note = $5, updated_at = now()
				WHERE id = $1`, id, in.SupplierID, in.Status, expected, in.Note); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `DELETE FROM retail_purchase_order_lines WHERE po_id = $1`, id); err != nil {
				return err
			}
		}
		var total int64
		seen := map[string]bool{}
		for i, l := range in.Lines {
			f := fmt.Sprintf("lines[%d]", i)
			pid := strings.ToLower(l.ProductID)
			if !apperr.IsUUID(pid) || seen[pid] {
				return apperr.Invalidf(f+".productId", "unknown product (or listed twice)")
			}
			seen[pid] = true
			m, ok := qty.ToMilli(l.Quantity)
			if !ok || m <= 0 {
				return apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
			}
			var cost int64
			if err := tx.QueryRow(ctx, `SELECT cost FROM retail_products WHERE id = $1 AND business_id = $2 AND NOT archived`, pid, businessID).Scan(&cost); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return apperr.Invalidf(f+".productId", "unknown product")
				}
				return err
			}
			if l.Cost != nil {
				if *l.Cost < 0 {
					return apperr.Invalidf(f+".cost", "0 or more")
				}
				cost = *l.Cost
			}
			total += qty.Amount(cost, m)
			if _, err := tx.Exec(ctx, `INSERT INTO retail_purchase_order_lines (po_id, position, product_id, quantity_milli, cost) VALUES ($1, $2, $3, $4, $5)`,
				id, i, pid, m, cost); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `UPDATE retail_purchase_orders SET total = $2 WHERE id = $1`, id, total)
		return err
	})
	if err != nil {
		return PurchaseOrder{}, err
	}
	return s.po(ctx, s.pool, storeID, id)
}

// SetPOStatus sends a draft or cancels an order that hasn't been fully received.
func (s *Service) SetPOStatus(ctx context.Context, userID, storeID, id, status string) (PurchaseOrder, error) {
	if _, err := s.require(ctx, userID, storeID); err != nil {
		return PurchaseOrder{}, err
	}
	if !apperr.IsUUID(id) {
		return PurchaseOrder{}, apperr.ErrNotFound
	}
	var from []string
	switch status {
	case "sent":
		from = []string{"draft"}
	case "cancelled":
		from = []string{"draft", "sent", "partly_received"}
	default:
		return PurchaseOrder{}, apperr.Invalidf("status", "sent or cancelled")
	}
	tag, err := s.pool.Exec(ctx, `UPDATE retail_purchase_orders SET status = $3, updated_at = now() WHERE id = $1 AND store_id = $2 AND status = ANY($4)`,
		id, storeID, status, from)
	if err != nil {
		return PurchaseOrder{}, err
	}
	if tag.RowsAffected() == 0 {
		if _, err := s.po(ctx, s.pool, storeID, id); err != nil {
			return PurchaseOrder{}, err
		}
		return PurchaseOrder{}, &apperr.Conflict{Field: "status", Message: "not possible from the order's status"}
	}
	return s.po(ctx, s.pool, storeID, id)
}

// Goods received --------------------------------------------------------------------------------------------

type GRNLine struct {
	ID         string       `json:"id"`
	ProductID  string       `json:"productId"`
	Name       string       `json:"name"`
	Unit       string       `json:"unit"`
	Quantity   float64      `json:"quantity"`
	Free       float64      `json:"free"`
	Cost       int64        `json:"cost"`
	Taxable    int64        `json:"taxable"`
	Tax        int64        `json:"tax"`
	Components []tax.Amount `json:"components"`
	LandedCost int64        `json:"landedCost"`
	BatchID    *string      `json:"batchId"`
	BatchNo    string       `json:"batchNo"`
	ExpiresOn  *string      `json:"expiresOn"`
	Returned   float64      `json:"returned"`
}

type GRN struct {
	ID           string    `json:"id"`
	StoreID      string    `json:"storeId"`
	Number       int64     `json:"number"`
	GRNNo        string    `json:"grnNo"`
	SupplierID   string    `json:"supplierId"`
	SupplierName string    `json:"supplierName"`
	POID         *string   `json:"poId"`
	BillNo       string    `json:"billNo"`
	BillDate     *string   `json:"billDate"`
	Note         string    `json:"note"`
	Subtotal     int64     `json:"subtotal"`
	Tax          int64     `json:"tax"`
	Charges      int64     `json:"charges"`
	Total        int64     `json:"total"`
	Returned     int64     `json:"returned"`
	CreatedBy    string    `json:"createdBy"`
	CreatedAt    time.Time `json:"createdAt"`
	Lines        []GRNLine `json:"lines"`
}

type GRNInput struct {
	SupplierID string  `json:"supplierId"`
	POID       string  `json:"poId"`
	BillNo     string  `json:"billNo"`
	BillDate   *string `json:"billDate"`
	Note       string  `json:"note"`
	Charges    int64   `json:"charges"`
	Lines      []struct {
		ProductID string  `json:"productId"`
		Quantity  float64 `json:"quantity"`
		Free      float64 `json:"free"`
		Cost      int64   `json:"cost"`      // per unit billed, before tax
		TaxRateID string  `json:"taxRateId"` // default: the product's rate
		BatchNo   string  `json:"batchNo"`
		ExpiresOn *string `json:"expiresOn"`
	} `json:"lines"`
}

const grnSelect = `SELECT g.id, g.store_id, g.number, st.code, g.supplier_id, su.name, g.po_id, g.bill_no, to_char(g.bill_date, 'YYYY-MM-DD'),
	g.note, g.subtotal, g.tax, g.charges, g.total, g.returned, g.created_by, g.created_at
	FROM retail_grns g JOIN stores st ON st.id = g.store_id JOIN suppliers su ON su.id = g.supplier_id`

func scanGRN(row pgx.Row) (GRN, error) {
	var g GRN
	var code string
	err := row.Scan(&g.ID, &g.StoreID, &g.Number, &code, &g.SupplierID, &g.SupplierName, &g.POID, &g.BillNo, &g.BillDate, &g.Note,
		&g.Subtotal, &g.Tax, &g.Charges, &g.Total, &g.Returned, &g.CreatedBy, &g.CreatedAt)
	g.GRNNo = fmt.Sprintf("%s-GRN%06d", code, g.Number)
	return g, err
}

func (s *Service) grn(ctx context.Context, storeID, id string) (GRN, error) {
	if !apperr.IsUUID(id) {
		return GRN{}, apperr.ErrNotFound
	}
	g, err := scanGRN(s.pool.QueryRow(ctx, grnSelect+` WHERE g.id = $1 AND g.store_id = $2`, id, storeID))
	if errors.Is(err, pgx.ErrNoRows) {
		return g, apperr.ErrNotFound
	}
	if err != nil {
		return g, err
	}
	rows, err := s.pool.Query(ctx, `SELECT l.id, l.product_id, p.name, p.unit, l.quantity_milli, l.free_milli, l.cost, l.taxable, l.tax,
		l.tax_components, l.landed_cost, l.batch_id, l.batch_no, to_char(l.expires_on, 'YYYY-MM-DD'), l.returned_milli
		FROM retail_grn_lines l JOIN retail_products p ON p.id = l.product_id WHERE l.grn_id = $1 ORDER BY l.position`, id)
	if err != nil {
		return g, err
	}
	defer rows.Close()
	g.Lines = []GRNLine{}
	for rows.Next() {
		var l GRNLine
		var q, f, r int64
		if err := rows.Scan(&l.ID, &l.ProductID, &l.Name, &l.Unit, &q, &f, &l.Cost, &l.Taxable, &l.Tax, &l.Components, &l.LandedCost,
			&l.BatchID, &l.BatchNo, &l.ExpiresOn, &r); err != nil {
			return g, err
		}
		l.Quantity, l.Free, l.Returned = qty.FromMilli(q), qty.FromMilli(f), qty.FromMilli(r)
		g.Lines = append(g.Lines, l)
	}
	return g, rows.Err()
}

func (s *Service) GRNs(ctx context.Context, userID, storeID, supplierID string) ([]GRN, error) {
	if _, err := s.require(ctx, userID, storeID); err != nil {
		return nil, err
	}
	args := []any{storeID}
	where := ` WHERE g.store_id = $1`
	if supplierID != "" && apperr.IsUUID(supplierID) {
		args = append(args, supplierID)
		where += ` AND g.supplier_id = $2`
	}
	rows, err := s.pool.Query(ctx, grnSelect+where+` ORDER BY g.created_at DESC LIMIT 200`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []GRN{}
	for rows.Next() {
		g, err := scanGRN(rows)
		if err != nil {
			return nil, err
		}
		g.Lines = []GRNLine{}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Service) GetGRN(ctx context.Context, userID, storeID, id string) (GRN, error) {
	if _, err := s.require(ctx, userID, storeID); err != nil {
		return GRN{}, err
	}
	return s.grn(ctx, storeID, id)
}

// Receive records goods received with the supplier's bill.
func (s *Service) Receive(ctx context.Context, userID, storeID string, in GRNInput) (GRN, error) {
	businessID, err := s.require(ctx, userID, storeID)
	if err != nil {
		return GRN{}, err
	}
	billDate, err := parseDate("billDate", in.BillDate)
	if err != nil {
		return GRN{}, err
	}
	in.BillNo, in.Note = strings.TrimSpace(in.BillNo), strings.TrimSpace(in.Note)
	if utf8.RuneCountInString(in.BillNo) > 40 {
		return GRN{}, apperr.Invalidf("billNo", "up to 40 characters")
	}
	if utf8.RuneCountInString(in.Note) > 500 {
		return GRN{}, apperr.Invalidf("note", "too long")
	}
	if in.Charges < 0 {
		return GRN{}, apperr.Invalidf("charges", "0 or more")
	}
	if len(in.Lines) == 0 || len(in.Lines) > 500 {
		return GRN{}, apperr.Invalidf("lines", "1–500 products")
	}
	if in.POID != "" && !apperr.IsUUID(in.POID) {
		return GRN{}, apperr.Invalidf("poId", "unknown purchase order")
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		supplier, err := s.biz.SupplierForPurchase(ctx, tx, businessID, in.SupplierID)
		if err != nil {
			return err
		}
		seller, err := s.biz.Seller(ctx, tx, storeID)
		if err != nil {
			return err
		}
		inter := tax.InterRegion(seller.Region, supplier.Region)
		var poID *string
		if in.POID != "" {
			var status, poSupplier string
			err := tx.QueryRow(ctx, `SELECT status, supplier_id FROM retail_purchase_orders WHERE id = $1 AND store_id = $2 FOR UPDATE`,
				in.POID, storeID).Scan(&status, &poSupplier)
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.Invalidf("poId", "unknown purchase order")
			}
			if err != nil {
				return err
			}
			if status == "cancelled" || status == "received" || poSupplier != supplier.ID {
				return apperr.Invalidf("poId", "this order is "+status+" or for another supplier")
			}
			poID = &in.POID
		}
		n, err := stock.Next(ctx, tx, storeID, "grn")
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO retail_grns (business_id, store_id, supplier_id, po_id, number, bill_no, bill_date, note,
			subtotal, tax, charges, total, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, $9, 0, $10) RETURNING id`,
			businessID, storeID, supplier.ID, poID, n, in.BillNo, billDate, in.Note, in.Charges, userID).Scan(&id); err != nil {
			return err
		}
		type line struct {
			pid             string
			milli, free     int64
			cost            int64
			res             tax.Result
			batchNo         string
			expires         *time.Time
			taxableForSplit int64
		}
		lines := make([]line, len(in.Lines))
		var subtotal, taxSum int64
		for i, li := range in.Lines {
			f := fmt.Sprintf("lines[%d]", i)
			l := line{pid: strings.ToLower(li.ProductID), cost: li.Cost, batchNo: strings.TrimSpace(li.BatchNo)}
			var ok bool
			if l.milli, ok = qty.ToMilli(li.Quantity); !ok || l.milli < 0 {
				return apperr.Invalidf(f+".quantity", "0 or more, up to 3 decimals")
			}
			if l.free, ok = qty.ToMilli(li.Free); !ok || l.free < 0 {
				return apperr.Invalidf(f+".free", "0 or more, up to 3 decimals")
			}
			if l.milli+l.free == 0 {
				return apperr.Invalidf(f+".quantity", "receive something")
			}
			if li.Cost < 0 {
				return apperr.Invalidf(f+".cost", "0 or more")
			}
			if utf8.RuneCountInString(l.batchNo) > 40 {
				return apperr.Invalidf(f+".batchNo", "up to 40 characters")
			}
			if l.expires, err = parseDate(f+".expiresOn", li.ExpiresOn); err != nil {
				return err
			}
			var bps int
			var rateID *string
			if !apperr.IsUUID(l.pid) {
				return apperr.Invalidf(f+".productId", "unknown product")
			}
			if err := tx.QueryRow(ctx, `SELECT tax_rate_bps, tax_rate_id FROM retail_products WHERE id = $1 AND business_id = $2 AND NOT archived`,
				l.pid, businessID).Scan(&bps, &rateID); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return apperr.Invalidf(f+".productId", "unknown product")
				}
				return err
			}
			rate := tax.Legacy(bps)
			if li.TaxRateID != "" {
				if err := s.biz.CheckTaxRate(ctx, tx, businessID, li.TaxRateID); err != nil {
					return apperr.Invalidf(f+".taxRateId", "unknown tax rate")
				}
				rateID = &li.TaxRateID
			}
			if rateID != nil {
				if r, found, err := s.biz.TaxRate(ctx, tx, businessID, *rateID); err != nil {
					return err
				} else if found {
					rate = r
				}
			}
			l.res = tax.Compute(qty.Amount(l.cost, l.milli), rate, false, inter)
			subtotal += l.res.Taxable
			taxSum += l.res.Tax
			lines[i] = l
		}
		// Charges spread over the lines by taxable value (by quantity when everything was free).
		var base int64
		for _, l := range lines {
			base += l.res.Taxable
		}
		byQty := base == 0
		if byQty {
			for _, l := range lines {
				base += l.milli + l.free
			}
		}
		var cum, done int64
		for i, l := range lines {
			if byQty {
				cum += l.milli + l.free
			} else {
				cum += l.res.Taxable
			}
			share := money.DivRound(in.Charges*cum, base) - done
			done += share
			landed := money.DivRound((l.res.Taxable+share)*1000, l.milli+l.free)
			mv := stock.Move{StoreID: storeID, BusinessID: businessID, ProductID: l.pid, Change: l.milli + l.free, Reason: "purchase",
				Note: in.BillNo, RefType: "grn", RefID: id, UserID: userID, BatchNo: l.batchNo, ExpiresOn: l.expires, Cost: landed}
			allocs, err := stock.Apply(ctx, tx, mv)
			if err != nil {
				return err
			}
			var batchID *string
			if len(allocs) > 0 {
				batchID = &allocs[0].BatchID
			}
			if _, err := tx.Exec(ctx, `INSERT INTO retail_grn_lines (grn_id, position, product_id, quantity_milli, free_milli, cost, taxable, tax,
				tax_components, landed_cost, batch_id, batch_no, expires_on) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
				id, i, l.pid, l.milli, l.free, l.cost, l.res.Taxable, l.res.Tax, l.res.Components, landed, batchID, l.batchNo, l.expires); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE retail_products SET cost = $2, updated_at = now() WHERE id = $1`, l.pid, landed); err != nil {
				return err
			}
			if poID != nil {
				if _, err := tx.Exec(ctx, `UPDATE retail_purchase_order_lines SET received_milli = received_milli + $3 WHERE po_id = $1 AND product_id = $2`,
					*poID, l.pid, l.milli+l.free); err != nil {
					return err
				}
			}
		}
		total := subtotal + taxSum + in.Charges
		if _, err := tx.Exec(ctx, `UPDATE retail_grns SET subtotal = $2, tax = $3, total = $4 WHERE id = $1`, id, subtotal, taxSum, total); err != nil {
			return err
		}
		if poID != nil {
			if _, err := tx.Exec(ctx, `UPDATE retail_purchase_orders SET updated_at = now(), status = CASE WHEN NOT EXISTS
				(SELECT 1 FROM retail_purchase_order_lines WHERE po_id = $1 AND received_milli < quantity_milli) THEN 'received' ELSE 'partly_received' END
				WHERE id = $1`, *poID); err != nil {
				return err
			}
		}
		_, err = s.biz.PostSupplier(ctx, tx, businessID, supplier.ID, business.SupplierEntry{StoreID: storeID, Kind: "bill", Amount: total,
			RefModule: "retail", RefID: id, RefNo: in.BillNo, Note: fmt.Sprintf("GRN %d", n), UserID: userID})
		return err
	})
	if err != nil {
		return GRN{}, err
	}
	return s.grn(ctx, storeID, id)
}

// Purchase returns ------------------------------------------------------------------------------------------

type ReturnLine struct {
	ProductID string  `json:"productId"`
	Name      string  `json:"name"`
	Quantity  float64 `json:"quantity"`
	Cost      int64   `json:"cost"`
	Taxable   int64   `json:"taxable"`
	Tax       int64   `json:"tax"`
}

type PurchaseReturn struct {
	ID           string       `json:"id"`
	StoreID      string       `json:"storeId"`
	Number       int64        `json:"number"`
	DebitNoteNo  string       `json:"debitNoteNo"`
	SupplierID   string       `json:"supplierId"`
	SupplierName string       `json:"supplierName"`
	GRNID        *string      `json:"grnId"`
	Reason       string       `json:"reason"`
	Taxable      int64        `json:"taxable"`
	Tax          int64        `json:"tax"`
	Total        int64        `json:"total"`
	CreatedBy    string       `json:"createdBy"`
	CreatedAt    time.Time    `json:"createdAt"`
	Lines        []ReturnLine `json:"lines"`
}

type ReturnInput struct {
	SupplierID string `json:"supplierId"`
	GRNID      string `json:"grnId"` // when set, lines name its lines and their cost and tax are used
	Reason     string `json:"reason"`
	Lines      []struct {
		ProductID string  `json:"productId"`
		GRNLineID string  `json:"grnLineId"`
		Quantity  float64 `json:"quantity"`
		Cost      *int64  `json:"cost"` // without a GRN line: default the product's cost
	} `json:"lines"`
}

const returnSelect = `SELECT r.id, r.store_id, r.number, st.code, r.supplier_id, su.name, r.grn_id, r.reason, r.taxable, r.tax, r.total,
	r.created_by, r.created_at FROM retail_purchase_returns r JOIN stores st ON st.id = r.store_id JOIN suppliers su ON su.id = r.supplier_id`

func scanReturn(row pgx.Row) (PurchaseReturn, error) {
	var r PurchaseReturn
	var code string
	err := row.Scan(&r.ID, &r.StoreID, &r.Number, &code, &r.SupplierID, &r.SupplierName, &r.GRNID, &r.Reason, &r.Taxable, &r.Tax, &r.Total,
		&r.CreatedBy, &r.CreatedAt)
	r.DebitNoteNo = fmt.Sprintf("%s-DN%06d", code, r.Number)
	return r, err
}

func (s *Service) purchaseReturn(ctx context.Context, storeID, id string) (PurchaseReturn, error) {
	if !apperr.IsUUID(id) {
		return PurchaseReturn{}, apperr.ErrNotFound
	}
	r, err := scanReturn(s.pool.QueryRow(ctx, returnSelect+` WHERE r.id = $1 AND r.store_id = $2`, id, storeID))
	if errors.Is(err, pgx.ErrNoRows) {
		return r, apperr.ErrNotFound
	}
	if err != nil {
		return r, err
	}
	rows, err := s.pool.Query(ctx, `SELECT l.product_id, p.name, l.quantity_milli, l.cost, l.taxable, l.tax FROM retail_purchase_return_lines l
		JOIN retail_products p ON p.id = l.product_id WHERE l.return_id = $1 ORDER BY l.position`, id)
	if err != nil {
		return r, err
	}
	defer rows.Close()
	r.Lines = []ReturnLine{}
	for rows.Next() {
		var l ReturnLine
		var m int64
		if err := rows.Scan(&l.ProductID, &l.Name, &m, &l.Cost, &l.Taxable, &l.Tax); err != nil {
			return r, err
		}
		l.Quantity = qty.FromMilli(m)
		r.Lines = append(r.Lines, l)
	}
	return r, rows.Err()
}

func (s *Service) PurchaseReturns(ctx context.Context, userID, storeID string) ([]PurchaseReturn, error) {
	if _, err := s.require(ctx, userID, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, returnSelect+` WHERE r.store_id = $1 ORDER BY r.created_at DESC LIMIT 200`, storeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PurchaseReturn{}
	for rows.Next() {
		r, err := scanReturn(rows)
		if err != nil {
			return nil, err
		}
		r.Lines = []ReturnLine{}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Service) GetPurchaseReturn(ctx context.Context, userID, storeID, id string) (PurchaseReturn, error) {
	if _, err := s.require(ctx, userID, storeID); err != nil {
		return PurchaseReturn{}, err
	}
	return s.purchaseReturn(ctx, storeID, id)
}

// Return sends stock back to a supplier: it leaves the store and comes off what we owe them (a debit note).
func (s *Service) Return(ctx context.Context, userID, storeID string, in ReturnInput) (PurchaseReturn, error) {
	businessID, err := s.require(ctx, userID, storeID)
	if err != nil {
		return PurchaseReturn{}, err
	}
	in.Reason = strings.TrimSpace(in.Reason)
	if utf8.RuneCountInString(in.Reason) > 300 {
		return PurchaseReturn{}, apperr.Invalidf("reason", "too long")
	}
	if len(in.Lines) == 0 || len(in.Lines) > 500 {
		return PurchaseReturn{}, apperr.Invalidf("lines", "1–500 products")
	}
	if in.GRNID != "" && !apperr.IsUUID(in.GRNID) {
		return PurchaseReturn{}, apperr.Invalidf("grnId", "unknown goods received note")
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		supplier, err := s.biz.SupplierForPurchase(ctx, tx, businessID, in.SupplierID)
		if err != nil {
			return err
		}
		seller, err := s.biz.Seller(ctx, tx, storeID)
		if err != nil {
			return err
		}
		var grnID *string
		if in.GRNID != "" {
			var grnSupplier string
			err := tx.QueryRow(ctx, `SELECT supplier_id FROM retail_grns WHERE id = $1 AND store_id = $2 FOR UPDATE`, in.GRNID, storeID).Scan(&grnSupplier)
			if errors.Is(err, pgx.ErrNoRows) || (err == nil && grnSupplier != supplier.ID) {
				return apperr.Invalidf("grnId", "not a goods received note of this supplier")
			}
			if err != nil {
				return err
			}
			grnID = &in.GRNID
		}
		n, err := stock.Next(ctx, tx, storeID, "return")
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO retail_purchase_returns (business_id, store_id, supplier_id, grn_id, number, reason, taxable, tax, total, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, $7) RETURNING id`, businessID, storeID, supplier.ID, grnID, n, in.Reason, userID).Scan(&id); err != nil {
			return err
		}
		var taxable, taxSum int64
		for i, li := range in.Lines {
			f := fmt.Sprintf("lines[%d]", i)
			m, ok := qty.ToMilli(li.Quantity)
			if !ok || m <= 0 {
				return apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
			}
			pid := strings.ToLower(li.ProductID)
			var cost, lineTaxable, lineTax int64
			var batchID, grnLine *string
			if grnID != nil {
				if !apperr.IsUUID(li.GRNLineID) {
					return apperr.Invalidf(f+".grnLineId", "a line of the goods received note")
				}
				var got, free, returned, gTaxable, gTax int64
				err := tx.QueryRow(ctx, `SELECT product_id, quantity_milli, free_milli, returned_milli, cost, taxable, tax, batch_id
					FROM retail_grn_lines WHERE id = $1 AND grn_id = $2 FOR UPDATE`, li.GRNLineID, *grnID).
					Scan(&pid, &got, &free, &returned, &cost, &gTaxable, &gTax, &batchID)
				if errors.Is(err, pgx.ErrNoRows) {
					return apperr.Invalidf(f+".grnLineId", "a line of the goods received note")
				}
				if err != nil {
					return err
				}
				if returned+m > got+free {
					return apperr.Invalidf(f+".quantity", fmt.Sprintf("only %v left to return", qty.FromMilli(got+free-returned)))
				}
				// Free units come back at no value: only billed units are worth something.
				billedBack := max(0, min(m, got-returned))
				if got > 0 {
					lineTaxable = money.DivRound(gTaxable*billedBack, got)
					lineTax = money.DivRound(gTax*billedBack, got)
				}
				grnLine = &li.GRNLineID
				if _, err := tx.Exec(ctx, `UPDATE retail_grn_lines SET returned_milli = returned_milli + $2 WHERE id = $1`, li.GRNLineID, m); err != nil {
					return err
				}
			} else {
				if !apperr.IsUUID(pid) {
					return apperr.Invalidf(f+".productId", "unknown product")
				}
				var bps int
				var rateID *string
				if err := tx.QueryRow(ctx, `SELECT cost, tax_rate_bps, tax_rate_id FROM retail_products WHERE id = $1 AND business_id = $2`,
					pid, businessID).Scan(&cost, &bps, &rateID); err != nil {
					if errors.Is(err, pgx.ErrNoRows) {
						return apperr.Invalidf(f+".productId", "unknown product")
					}
					return err
				}
				if li.Cost != nil {
					if *li.Cost < 0 {
						return apperr.Invalidf(f+".cost", "0 or more")
					}
					cost = *li.Cost
				}
				rate := tax.Legacy(bps)
				if rateID != nil {
					if r, found, err := s.biz.TaxRate(ctx, tx, businessID, *rateID); err != nil {
						return err
					} else if found {
						rate = r
					}
				}
				res := tax.Compute(qty.Amount(cost, m), rate, false, tax.InterRegion(seller.Region, supplier.Region))
				lineTaxable, lineTax = res.Taxable, res.Tax
			}
			mv := stock.Move{StoreID: storeID, BusinessID: businessID, ProductID: pid, Change: -m, Reason: "purchase_return",
				Note: in.Reason, RefType: "purchase_return", RefID: id, UserID: userID, ExpiredPolicy: "warn"}
			if batchID != nil {
				mv.BatchID = *batchID
			}
			if _, err := stock.Apply(ctx, tx, mv); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO retail_purchase_return_lines (return_id, position, product_id, grn_line_id, batch_id, quantity_milli,
				cost, taxable, tax) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, id, i, pid, grnLine, batchID, m, cost, lineTaxable, lineTax); err != nil {
				return err
			}
			taxable += lineTaxable
			taxSum += lineTax
		}
		total := taxable + taxSum
		if _, err := tx.Exec(ctx, `UPDATE retail_purchase_returns SET taxable = $2, tax = $3, total = $4 WHERE id = $1`, id, taxable, taxSum, total); err != nil {
			return err
		}
		if grnID != nil {
			if _, err := tx.Exec(ctx, `UPDATE retail_grns SET returned = returned + $2 WHERE id = $1`, *grnID, total); err != nil {
				return err
			}
		}
		_, err = s.biz.PostSupplier(ctx, tx, businessID, supplier.ID, business.SupplierEntry{StoreID: storeID, Kind: "return", Amount: -total,
			RefModule: "retail", RefID: id, RefNo: fmt.Sprintf("DN%06d", n), Note: in.Reason, UserID: userID})
		return err
	})
	if err != nil {
		return PurchaseReturn{}, err
	}
	return s.purchaseReturn(ctx, storeID, id)
}
