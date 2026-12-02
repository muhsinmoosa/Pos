package sales

import (
	"context"
	"fmt"
	"strings"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/qty"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

// Documents lists a business's sales (invoices) and refunds (credit notes) for the core reports. Everything comes
// from what was stored at the time; nothing is recomputed.
func (s *Service) Documents(ctx context.Context, f module.ReportFilter) ([]module.Document, error) {
	return s.documents(ctx, f, "")
}

// Document finds one sale or refund by ID (module.DocumentFinder), for e-invoices.
func (s *Service) Document(ctx context.Context, businessID, id string) (module.Document, error) {
	if !apperr.IsUUID(id) {
		return module.Document{}, apperr.ErrNotFound
	}
	docs, err := s.documents(ctx, module.ReportFilter{BusinessID: businessID}, strings.ToLower(id))
	if err != nil {
		return module.Document{}, err
	}
	if len(docs) == 0 {
		return module.Document{}, apperr.ErrNotFound
	}
	return docs[0], nil
}

// documents lists the filter's documents, or the one with this ID (dates ignored).
func (s *Service) documents(ctx context.Context, f module.ReportFilter, id string) ([]module.Document, error) {
	args := []any{f.BusinessID}
	saleFilter, refundFilter := ``, ``
	if id != "" {
		args = append(args, id)
		saleFilter, refundFilter = ` AND s.id = $2`, ` AND r.id = $2`
	} else {
		args = append(args, f.From, f.To)
		saleFilter = ` AND s.occurred_at >= $2 AND s.occurred_at < $3`
		refundFilter = ` AND r.created_at >= $2 AND r.created_at < $3`
		if len(f.StoreIDs) > 0 {
			args = append(args, f.StoreIDs)
			saleFilter += ` AND st.id = ANY($4::uuid[])`
			refundFilter += ` AND st.id = ANY($4::uuid[])`
		}
	}
	out := []module.Document{}

	// Invoices.
	rows, err := s.pool.Query(ctx, `SELECT s.id, s.store_id, st.code, s.number, s.occurred_at, s.cashier_id, s.customer_id, s.customer_name,
		s.customer_tax_id, s.place_of_supply, COALESCE(s.seller->>'region', st.region, ''), s.discount, s.round_off, s.total
		FROM retail_sales s JOIN stores st ON st.id = s.store_id
		WHERE st.business_id = $1`+saleFilter+` ORDER BY s.occurred_at`, args...)
	if err != nil {
		return nil, err
	}
	idx := map[string]int{}
	var ids []string
	for rows.Next() {
		var d module.Document
		var code string
		var number int64
		var customer *string
		if err := rows.Scan(&d.ID, &d.StoreID, &code, &number, &d.Date, &d.StaffID, &customer, &d.CustomerName, &d.CustomerTaxID,
			&d.PlaceOfSupply, &d.SellerRegion, &d.Discount, &d.RoundOff, &d.Total); err != nil {
			rows.Close()
			return nil, err
		}
		d.Module, d.Kind, d.Channel = "retail", "invoice", "counter"
		d.No = fmt.Sprintf("%s-%06d", code, number)
		if customer != nil {
			d.CustomerID = *customer
		}
		if d.PlaceOfSupply == "" {
			d.PlaceOfSupply = d.SellerRegion
		}
		d.Lines, d.Payments = []module.DocLine{}, []module.DocPayment{}
		idx[d.ID] = len(out)
		ids = append(ids, d.ID)
		out = append(out, d)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(ids) > 0 {
		rows, err = s.pool.Query(ctx, `SELECT l.sale_id, l.product_id, l.name, COALESCE(c.name, ''), l.tax_code, l.unit, l.quantity_milli,
			l.taxable, l.tax, l.total, l.unit_cost, l.tax_components
			FROM retail_sale_lines l LEFT JOIN retail_products p ON p.id = l.product_id LEFT JOIN retail_categories c ON c.id = p.category_id
			WHERE l.sale_id = ANY($1::uuid[]) ORDER BY l.sale_id, l.position`, ids)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var sid string
			var l module.DocLine
			var unitCost int64
			if err := rows.Scan(&sid, &l.ItemID, &l.Name, &l.Category, &l.TaxCode, &l.Unit, &l.QtyMilli, &l.Taxable, &l.Tax, &l.Total,
				&unitCost, &l.Components); err != nil {
				rows.Close()
				return nil, err
			}
			l.Cost = qty.Amount(unitCost, l.QtyMilli)
			out[idx[sid]].Lines = append(out[idx[sid]].Lines, l)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
		rows, err = s.pool.Query(ctx, `SELECT p.sale_id, p.method, p.amount - CASE WHEN p.method = 'cash'
				AND p.position = (SELECT min(position) FROM retail_sale_payments c WHERE c.sale_id = p.sale_id AND c.method = 'cash')
				THEN s.change ELSE 0 END
			FROM retail_sale_payments p JOIN retail_sales s ON s.id = p.sale_id WHERE p.sale_id = ANY($1::uuid[]) ORDER BY p.sale_id, p.position`, ids)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var sid string
			var p module.DocPayment
			if err := rows.Scan(&sid, &p.Method, &p.Amount); err != nil {
				rows.Close()
				return nil, err
			}
			out[idx[sid]].Payments = append(out[idx[sid]].Payments, p)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}

	// Credit notes.
	rows, err = s.pool.Query(ctx, `SELECT r.id, s.store_id, st.code, r.number, s.number, r.created_at, r.user_id, s.customer_id, s.customer_name,
		s.customer_tax_id, s.place_of_supply, COALESCE(s.seller->>'region', st.region, ''), r.round_off, r.amount, r.method, r.credited
		FROM retail_refunds r JOIN retail_sales s ON s.id = r.sale_id JOIN stores st ON st.id = s.store_id
		WHERE st.business_id = $1`+refundFilter+` ORDER BY r.created_at`, args...)
	if err != nil {
		return nil, err
	}
	ridx := map[string]int{}
	var rids []string
	for rows.Next() {
		var d module.Document
		var code, method string
		var number *int64
		var saleNo, credited int64
		var customer *string
		if err := rows.Scan(&d.ID, &d.StoreID, &code, &number, &saleNo, &d.Date, &d.StaffID, &customer, &d.CustomerName, &d.CustomerTaxID,
			&d.PlaceOfSupply, &d.SellerRegion, &d.RoundOff, &d.Total, &method, &credited); err != nil {
			rows.Close()
			return nil, err
		}
		d.Module, d.Kind, d.Channel = "retail", "credit_note", "counter"
		if number != nil {
			d.No = fmt.Sprintf("%s-R%06d", code, *number)
		}
		d.OriginalNo = fmt.Sprintf("%s-%06d", code, saleNo)
		if customer != nil {
			d.CustomerID = *customer
		}
		if d.PlaceOfSupply == "" {
			d.PlaceOfSupply = d.SellerRegion
		}
		d.Lines, d.Payments = []module.DocLine{}, []module.DocPayment{}
		if credited > 0 {
			d.Payments = append(d.Payments, module.DocPayment{Method: "exchange", Amount: credited})
		}
		if d.Total-credited > 0 {
			d.Payments = append(d.Payments, module.DocPayment{Method: method, Amount: d.Total - credited})
		}
		ridx[d.ID] = len(out)
		rids = append(rids, d.ID)
		out = append(out, d)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(rids) > 0 {
		rows, err = s.pool.Query(ctx, `SELECT rl.refund_id, l.product_id, l.name, COALESCE(c.name, ''), l.tax_code, l.unit, rl.quantity_milli,
			rl.taxable, rl.tax, rl.amount, l.unit_cost, rl.components
			FROM retail_refund_lines rl JOIN retail_sale_lines l ON l.id = rl.line_id
			LEFT JOIN retail_products p ON p.id = l.product_id LEFT JOIN retail_categories c ON c.id = p.category_id
			WHERE rl.refund_id = ANY($1::uuid[]) ORDER BY rl.refund_id, l.position`, rids)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var rid string
			var l module.DocLine
			var unitCost int64
			var comps []tax.Amount
			if err := rows.Scan(&rid, &l.ItemID, &l.Name, &l.Category, &l.TaxCode, &l.Unit, &l.QtyMilli, &l.Taxable, &l.Tax, &l.Total,
				&unitCost, &comps); err != nil {
				return nil, err
			}
			l.Cost = qty.Amount(unitCost, l.QtyMilli)
			l.Components = comps
			out[ridx[rid]].Lines = append(out[ridx[rid]].Lines, l)
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return out, nil
}
