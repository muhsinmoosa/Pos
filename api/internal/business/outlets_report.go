package business

import (
	"context"
	"sort"
	"time"
)

// OutletRow is one location's figures in the head-office comparison.
type OutletRow struct {
	StoreID     string `json:"storeId"`
	Name        string `json:"name"`
	Code        string `json:"code"`
	Invoices    int    `json:"invoices"`
	CreditNotes int    `json:"creditNotes"`
	Gross       int64  `json:"gross"`
	Returns     int64  `json:"returns"`
	Net         int64  `json:"net"`
	Taxable     int64  `json:"taxable"` // net of credit notes
	Tax         int64  `json:"tax"`
	Discount    int64  `json:"discount"`
	Cost        int64  `json:"cost"`
	Margin      int64  `json:"margin"` // taxable − cost (cost is 0 when unknown)
	AverageBill int64  `json:"averageBill"`
	ShareBps    int    `json:"shareBps"` // of the business's net sales
}

type OutletComparison struct {
	Currency string      `json:"currency"`
	From     string      `json:"from"`
	To       string      `json:"to"`
	Outlets  []OutletRow `json:"outlets"` // every location, busiest first; those with no sales too
	Total    OutletRow   `json:"total"`
}

// Outlets compares the business's locations side by side over a period (head office: business can_view_reports).
func (s *Service) Outlets(ctx context.Context, userID string, rq ReportQuery) (OutletComparison, error) {
	rq.StoreID = ""
	docs, currency, err := s.documents(ctx, userID, rq)
	if err != nil {
		return OutletComparison{}, err
	}
	rows := map[string]*OutletRow{}
	var order []string
	q, err := s.pool.Query(ctx, `SELECT id::text, name, code FROM stores WHERE business_id = $1 ORDER BY lower(name)`, rq.BusinessID)
	if err != nil {
		return OutletComparison{}, err
	}
	for q.Next() {
		r := &OutletRow{}
		if err := q.Scan(&r.StoreID, &r.Name, &r.Code); err != nil {
			q.Close()
			return OutletComparison{}, err
		}
		rows[r.StoreID] = r
		order = append(order, r.StoreID)
	}
	q.Close()
	if err := q.Err(); err != nil {
		return OutletComparison{}, err
	}
	for _, d := range docs {
		r := rows[d.StoreID]
		if r == nil {
			continue
		}
		sign := int64(1)
		if d.Kind == "credit_note" {
			sign = -1
			r.CreditNotes++
			r.Returns += d.Total
		} else {
			r.Invoices++
			r.Gross += d.Total
			r.Discount += d.Discount
		}
		for _, l := range d.Lines {
			r.Taxable += sign * l.Taxable
			r.Tax += sign * l.Tax
			r.Cost += sign * l.Cost
		}
	}
	out := OutletComparison{Currency: currency, From: rq.From.Format(time.RFC3339), To: rq.To.Format(time.RFC3339),
		Outlets: make([]OutletRow, 0, len(order)), Total: OutletRow{Name: "All outlets"}}
	t := &out.Total
	for _, id := range order {
		r := rows[id]
		r.Net = r.Gross - r.Returns
		r.Margin = r.Taxable - r.Cost
		if r.Invoices > 0 {
			r.AverageBill = r.Gross / int64(r.Invoices)
		}
		t.Invoices += r.Invoices
		t.CreditNotes += r.CreditNotes
		t.Gross += r.Gross
		t.Returns += r.Returns
		t.Net += r.Net
		t.Taxable += r.Taxable
		t.Tax += r.Tax
		t.Discount += r.Discount
		t.Cost += r.Cost
		t.Margin += r.Margin
	}
	if t.Invoices > 0 {
		t.AverageBill = t.Gross / int64(t.Invoices)
	}
	for _, id := range order {
		r := rows[id]
		if t.Net > 0 {
			r.ShareBps = int(r.Net * 10000 / t.Net)
		}
		out.Outlets = append(out.Outlets, *r)
	}
	if t.Net > 0 {
		t.ShareBps = 10000
	}
	sort.SliceStable(out.Outlets, func(i, j int) bool { return out.Outlets[i].Net > out.Outlets[j].Net })
	return out, nil
}
