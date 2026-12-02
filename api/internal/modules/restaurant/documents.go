package restaurant

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

// The restaurant's paid orders count in the core reports (sales, tax, HSN summary, GSTR-1, CSV) as invoices.
var _ module.Reporter = (*Module)(nil)

// Documents lists paid orders closed in [From, To) as invoices, from what was stored when they were billed:
// lines with their tax components, service and packaging charges as lines of their own, payments net of change,
// channel (dine_in, takeaway, delivery, online), the waiter, the customer's tax ID and place of supply. A line's
// cost is its recipe at the ingredients' current costs (food cost).
func (m *Module) Documents(ctx context.Context, _ module.Querier, f module.ReportFilter) ([]module.Document, error) {
	docs, err := m.svc.documents(ctx, f, "")
	if err != nil {
		return nil, err
	}
	notes, err := m.svc.creditNotes(ctx, f, "")
	return append(docs, notes...), err
}

// The core finds one paid order or credit note (e-invoices, accounting links) without a date range.
var _ module.DocumentFinder = (*Module)(nil)

func (m *Module) Document(ctx context.Context, _ module.Querier, businessID, id string) (module.Document, error) {
	return m.svc.document(ctx, businessID, id)
}

func (s *Service) document(ctx context.Context, businessID, id string) (module.Document, error) {
	if !apperr.IsUUID(id) {
		return module.Document{}, apperr.ErrNotFound
	}
	f := module.ReportFilter{BusinessID: businessID, From: time.Unix(0, 0), To: time.Now().AddDate(100, 0, 0)}
	docs, err := s.documents(ctx, f, strings.ToLower(id))
	if err != nil {
		return module.Document{}, err
	}
	if len(docs) == 0 {
		if docs, err = s.creditNotes(ctx, f, strings.ToLower(id)); err != nil {
			return module.Document{}, err
		}
	}
	if len(docs) == 0 {
		return module.Document{}, apperr.ErrNotFound
	}
	return docs[0], nil
}

// documents lists paid orders (only orderID when not "").
func (s *Service) documents(ctx context.Context, f module.ReportFilter, orderID string) ([]module.Document, error) {
	rows, err := s.pool.Query(ctx, `SELECT o.id, o.store_id, st.code, o.number, o.invoice_no, o.closed_at, o.type, COALESCE(o.created_by::text, ''),
		COALESCE(o.customer_id::text, ''), o.customer_name, COALESCE(cu.tax_id, ''), o.place_of_supply, o.seller_region, o.discount,
		o.charges, o.round_off, o.total
		FROM restaurant_orders o JOIN stores st ON st.id = o.store_id LEFT JOIN customers cu ON cu.id = o.customer_id
		WHERE o.business_id = $1 AND o.status = 'paid' AND o.closed_at >= $2 AND o.closed_at < $3
		AND (COALESCE(cardinality($4::uuid[]), 0) = 0 OR o.store_id = ANY($4::uuid[])) AND ($5 = '' OR o.id::text = $5)
		ORDER BY o.closed_at`, f.BusinessID, f.From, f.To, f.StoreIDs, orderID)
	if err != nil {
		return nil, err
	}
	var docs []module.Document
	idx := map[string]int{}
	for rows.Next() {
		var d module.Document
		var code string
		var number int64
		var invoice *int64
		if err := rows.Scan(&d.ID, &d.StoreID, &code, &number, &invoice, &d.Date, &d.Channel, &d.StaffID, &d.CustomerID, &d.CustomerName,
			&d.CustomerTaxID, &d.PlaceOfSupply, &d.SellerRegion, &d.Discount, &d.Charges, &d.RoundOff, &d.Total); err != nil {
			rows.Close()
			return nil, err
		}
		d.Module, d.Kind, d.No = ID, "invoice", fmt.Sprintf("%s-%04d", code, number)
		if invoice != nil {
			d.No = invoiceNo(code, *invoice)
		}
		if d.PlaceOfSupply == "" {
			d.PlaceOfSupply = d.SellerRegion
		}
		d.Lines, d.Payments = []module.DocLine{}, []module.DocPayment{}
		idx[d.ID] = len(docs)
		docs = append(docs, d)
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(docs) == 0 {
		return docs, err
	}
	ids := make([]string, len(docs))
	for i, d := range docs {
		ids[i] = d.ID
	}
	// Food cost per portion of each dish, at today's ingredient costs (thousandths of a minor unit).
	cost := map[string]int64{}
	crow, err := s.pool.Query(ctx, `SELECT r.item_id, sum(r.quantity_milli * g.cost) FROM restaurant_recipe_lines r
		JOIN restaurant_ingredients g ON g.id = r.ingredient_id WHERE r.business_id = $1 GROUP BY r.item_id`, f.BusinessID)
	if err != nil {
		return nil, err
	}
	for crow.Next() {
		var id string
		var c int64
		if err := crow.Scan(&id, &c); err != nil {
			crow.Close()
			return nil, err
		}
		cost[id] = c
	}
	crow.Close()
	if err := crow.Err(); err != nil {
		return nil, err
	}
	rows, err = s.pool.Query(ctx, `SELECT l.order_id, COALESCE(l.item_id::text, ''), l.name, COALESCE(c.name, ''), l.tax_code, l.quantity_milli,
		l.unit_price, l.discount, l.taxable, l.tax, l.total, l.tax_components, l.tax_rate_bps, l.tax_rate, l.recipe_scale_milli, l.parts,
		(SELECT COALESCE(o.prices_include_tax, b.prices_include_tax) FROM restaurant_orders o JOIN businesses b ON b.id = o.business_id
			WHERE o.id = l.order_id)
		FROM restaurant_order_lines l LEFT JOIN restaurant_items i ON i.id = l.item_id
		LEFT JOIN restaurant_categories c ON c.id = i.category_id
		WHERE l.order_id = ANY($1::uuid[]) AND NOT l.voided ORDER BY l.order_id, l.position`, ids)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var oid string
		var l module.DocLine
		var price, discount, scale int64
		var taxable, tx, total *int64
		var comps, rate, parts []byte
		var bps int
		var inclusive bool
		if err := rows.Scan(&oid, &l.ItemID, &l.Name, &l.Category, &l.TaxCode, &l.QtyMilli, &price, &discount, &taxable, &tx, &total,
			&comps, &bps, &rate, &scale, &parts, &inclusive); err != nil {
			rows.Close()
			return nil, err
		}
		l.Unit = "each"
		if taxable != nil && comps != nil {
			l.Taxable, l.Tax, l.Total = *taxable, *tx, *total
			_ = json.Unmarshal(comps, &l.Components)
		} else { // lines from before tax components were stored
			r := tax.Compute(qty.Amount(price, l.QtyMilli)-discount, lineRate(bps, rate), inclusive, false)
			l.Taxable, l.Tax, l.Total, l.Components = r.Taxable, r.Tax, r.Total, r.Components
		}
		unitCost := money.DivRound(cost[l.ItemID]*scale, 1000)
		var ps []LinePart
		_ = json.Unmarshal(parts, &ps)
		for _, p := range ps {
			pm, _ := qty.ToMilli(p.Quantity)
			unitCost += money.DivRound(cost[p.ItemID]*pm, 1000)
		}
		l.Cost = money.DivRound(unitCost*l.QtyMilli, 1000*1000)
		d := &docs[idx[oid]]
		d.Lines = append(d.Lines, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows, err = s.pool.Query(ctx, `SELECT order_id, kind, name, tax_code, taxable, tax, total, tax_components FROM restaurant_order_charges
		WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, kind DESC`, ids)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var oid, kind string
		var l module.DocLine
		var comps []byte
		if err := rows.Scan(&oid, &kind, &l.Name, &l.TaxCode, &l.Taxable, &l.Tax, &l.Total, &comps); err != nil {
			rows.Close()
			return nil, err
		}
		l.Category, l.Unit, l.QtyMilli = "Charges", "each", 1000
		_ = json.Unmarshal(comps, &l.Components)
		d := &docs[idx[oid]]
		d.Lines = append(d.Lines, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows, err = s.pool.Query(ctx, `SELECT order_id, method, sum(amount - change) FROM restaurant_payments
		WHERE order_id = ANY($1::uuid[]) GROUP BY order_id, method ORDER BY order_id, method`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var oid string
		var p module.DocPayment
		if err := rows.Scan(&oid, &p.Method, &p.Amount); err != nil {
			return nil, err
		}
		d := &docs[idx[oid]]
		d.Payments = append(d.Payments, p)
	}
	return docs, rows.Err()
}

// creditNotes lists refunds made in [From, To) as credit notes (only refundID when not ""): the lines and charges
// given back with their tax components, the refund's round-off and method, against the bill's invoice number.
// Food isn't returned, so a credit note carries no cost.
func (s *Service) creditNotes(ctx context.Context, f module.ReportFilter, refundID string) ([]module.Document, error) {
	rows, err := s.pool.Query(ctx, `SELECT r.id, r.store_id, st.code, r.number, o.invoice_no, o.number, r.created_at, COALESCE(r.user_id::text, ''),
		o.type, COALESCE(o.customer_id::text, ''), o.customer_name, COALESCE(cu.tax_id, ''), o.place_of_supply, o.seller_region,
		r.round_off, r.amount, r.method
		FROM restaurant_refunds r JOIN restaurant_orders o ON o.id = r.order_id JOIN stores st ON st.id = r.store_id
		LEFT JOIN customers cu ON cu.id = o.customer_id
		WHERE r.business_id = $1 AND r.created_at >= $2 AND r.created_at < $3
		AND (COALESCE(cardinality($4::uuid[]), 0) = 0 OR r.store_id = ANY($4::uuid[])) AND ($5 = '' OR r.id::text = $5)
		ORDER BY r.created_at`, f.BusinessID, f.From, f.To, f.StoreIDs, refundID)
	if err != nil {
		return nil, err
	}
	var docs []module.Document
	idx := map[string]int{}
	var ids []string
	for rows.Next() {
		var d module.Document
		var code, method string
		var number, orderNo int64
		var invoice *int64
		if err := rows.Scan(&d.ID, &d.StoreID, &code, &number, &invoice, &orderNo, &d.Date, &d.StaffID, &d.Channel, &d.CustomerID,
			&d.CustomerName, &d.CustomerTaxID, &d.PlaceOfSupply, &d.SellerRegion, &d.RoundOff, &d.Total, &method); err != nil {
			rows.Close()
			return nil, err
		}
		d.Module, d.Kind, d.No = ID, "credit_note", creditNoteNo(code, number)
		d.OriginalNo = fmt.Sprintf("%s-%04d", code, orderNo)
		if invoice != nil {
			d.OriginalNo = invoiceNo(code, *invoice)
		}
		if d.PlaceOfSupply == "" {
			d.PlaceOfSupply = d.SellerRegion
		}
		d.Lines, d.Payments = []module.DocLine{}, []module.DocPayment{{Method: method, Amount: d.Total}}
		idx[d.ID] = len(docs)
		ids = append(ids, d.ID)
		docs = append(docs, d)
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(docs) == 0 {
		return docs, err
	}
	rows, err = s.pool.Query(ctx, `SELECT rl.refund_id, COALESCE(l.item_id::text, ''), rl.name, COALESCE(c.name, CASE WHEN rl.charge_kind IS NULL
		THEN '' ELSE 'Charges' END), rl.tax_code, rl.quantity_milli, l.quantity_milli, rl.taxable, rl.tax, rl.amount, rl.components
		FROM restaurant_refund_lines rl LEFT JOIN restaurant_order_lines l ON l.id = rl.line_id
		LEFT JOIN restaurant_items i ON i.id = l.item_id LEFT JOIN restaurant_categories c ON c.id = i.category_id
		WHERE rl.refund_id = ANY($1::uuid[]) ORDER BY rl.refund_id, rl.position`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var rid string
		var l module.DocLine
		var lineQty *int64
		var comps []byte
		if err := rows.Scan(&rid, &l.ItemID, &l.Name, &l.Category, &l.TaxCode, &l.QtyMilli, &lineQty, &l.Taxable, &l.Tax, &l.Total, &comps); err != nil {
			return nil, err
		}
		l.Unit = "each"
		if l.QtyMilli == 0 && lineQty == nil {
			l.QtyMilli = 1000 // a charge
		}
		_ = json.Unmarshal(comps, &l.Components)
		d := &docs[idx[rid]]
		d.Lines = append(d.Lines, l)
	}
	return docs, rows.Err()
}
