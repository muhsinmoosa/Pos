package restaurant

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

// recalc works out an order's lines, charges and totals, and stores them (bills and reports read what is stored,
// so a paid order is never recomputed).
//
//   - Each line: the bill discount comes off first, then tax.Compute with the line's rate snapshot (or its single
//     legacy rate). Line prices include tax per the business setting, unless the order says otherwise (online
//     orders priced before tax). Inter-region tax (IGST) when the linked customer's region differs from the
//     seller's.
//   - Packaging: takeaway and delivery orders pay each dish's packaging charge, taxed like the dish.
//   - Service charge: a percentage of the food's taxable value, taxed on top at the outlet's chosen rate.
//   - Round-off to the business's step.
func (s *Service) recalc(ctx context.Context, tx pgx.Tx, orderID string) error {
	var storeID, typ string
	var includeTax bool
	var discountBps, scBps int
	var scRate []byte
	var buyer *string
	if err := tx.QueryRow(ctx, `SELECT o.store_id, o.type, COALESCE(o.prices_include_tax, b.prices_include_tax), o.discount_bps,
		o.service_charge_bps, o.service_charge_rate, cu.region
		FROM restaurant_orders o JOIN businesses b ON b.id = o.business_id LEFT JOIN customers cu ON cu.id = o.customer_id
		WHERE o.id = $1`, orderID).Scan(&storeID, &typ, &includeTax, &discountBps, &scBps, &scRate, &buyer); err != nil {
		return err
	}
	seller, err := s.biz.Seller(ctx, tx, storeID)
	if err != nil {
		return err
	}
	placeOfSupply := seller.Region
	if buyer != nil && *buyer != "" {
		placeOfSupply = *buyer
	}
	inter := buyer != nil && tax.InterRegion(seller.Region, *buyer)

	type lineCalc struct {
		id       string
		discount int64
		res      tax.Result
	}
	rows, err := tx.Query(ctx, `SELECT id, quantity_milli, unit_price, tax_rate_bps, tax_rate, packaging, tax_code
		FROM restaurant_order_lines WHERE order_id = $1 AND NOT voided ORDER BY position`, orderID)
	if err != nil {
		return err
	}
	var calcs []lineCalc
	var subtotal, discount, taxSum, total, foodTaxable int64
	pack := Charge{Kind: "packaging", Name: "Packaging", TaxComponents: []tax.Amount{}}
	packs := typ == "takeaway" || typ == "delivery"
	for rows.Next() {
		var id string
		var m, price, packaging int64
		var bps int
		var rate []byte
		var code string
		if err := rows.Scan(&id, &m, &price, &bps, &rate, &packaging, &code); err != nil {
			rows.Close()
			return err
		}
		r := lineRate(bps, rate)
		amount := qty.Amount(price, m)
		d := money.DivRound(amount*int64(discountBps), 10000)
		res := tax.Compute(amount-d, r, includeTax, inter)
		calcs = append(calcs, lineCalc{id: id, discount: d, res: res})
		subtotal, discount, taxSum, total, foodTaxable = subtotal+amount, discount+d, taxSum+res.Tax, total+res.Total, foodTaxable+res.Taxable
		if packs && packaging > 0 {
			p := tax.Compute(qty.Amount(packaging, m), r, includeTax, inter)
			pack.Taxable, pack.Tax, pack.Total = pack.Taxable+p.Taxable, pack.Tax+p.Tax, pack.Total+p.Total
			pack.TaxComponents = tax.Add(pack.TaxComponents, p.Components)
			if pack.TaxCode == "" {
				pack.TaxCode = code // packaging goes with the food it holds
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, c := range calcs {
		comps, _ := json.Marshal(c.res.Components)
		if _, err := tx.Exec(ctx, `UPDATE restaurant_order_lines SET discount = $2, taxable = $3, tax = $4, total = $5, tax_components = $6
			WHERE id = $1`, c.id, c.discount, c.res.Taxable, c.res.Tax, c.res.Total, comps); err != nil {
			return err
		}
	}
	charges := []Charge{}
	if pack.Total > 0 {
		charges = append(charges, pack)
	}
	if scBps > 0 && foodTaxable > 0 {
		var r tax.Rate
		if scRate != nil {
			_ = json.Unmarshal(scRate, &r)
		}
		st, err := s.settings(ctx, tx, storeID)
		if err != nil {
			return err
		}
		res := tax.Compute(money.DivRound(foodTaxable*int64(scBps), 10000), r, false, inter)
		charges = append(charges, Charge{Kind: "service", Name: "Service charge", RateBps: scBps, TaxCode: st.ServiceChargeTaxCode,
			Taxable: res.Taxable, Tax: res.Tax, Total: res.Total, TaxComponents: res.Components})
	}
	if _, err := tx.Exec(ctx, `DELETE FROM restaurant_order_charges WHERE order_id = $1`, orderID); err != nil {
		return err
	}
	var chargesTotal int64
	for _, c := range charges {
		comps, _ := json.Marshal(c.TaxComponents)
		if _, err := tx.Exec(ctx, `INSERT INTO restaurant_order_charges (order_id, kind, name, rate_bps, tax_code, taxable, tax, total, tax_components)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, orderID, c.Kind, c.Name, c.RateBps, c.TaxCode, c.Taxable, c.Tax, c.Total, comps); err != nil {
			return err
		}
		chargesTotal += c.Total
		taxSum += c.Tax
	}
	total += chargesTotal
	roundOff := business.RoundOff(total, seller.RoundTo)
	_, err = tx.Exec(ctx, `UPDATE restaurant_orders SET subtotal = $2, discount = $3, tax = $4, charges = $5, round_off = $6, total = $7,
		seller_region = $8, place_of_supply = $9, inter_region = $10, updated_at = now() WHERE id = $1`,
		orderID, subtotal, discount, taxSum, chargesTotal, roundOff, total+roundOff, seller.Region, placeOfSupply, inter)
	return err
}
