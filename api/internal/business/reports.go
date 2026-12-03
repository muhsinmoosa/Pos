package business

import (
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

// Reports across modules and locations, built from the Documents each module lists (module.Reporter).

type ReportQuery struct {
	BusinessID string
	StoreID    string // "" = every store the caller may report on
	From, To   time.Time
}

// documents gathers the documents of every module that is on, after checking the caller may see the reports.
func (s *Service) documents(ctx context.Context, userID string, rq ReportQuery) ([]module.Document, string, error) {
	if !rq.From.Before(rq.To) {
		return nil, "", apperr.Invalidf("from", "from must be before to")
	}
	if rq.To.Sub(rq.From) > 400*24*time.Hour {
		return nil, "", apperr.Invalidf("to", "at most about a year at a time")
	}
	var stores []string
	if rq.StoreID != "" {
		if err := s.RequireStore(ctx, userID, authz.CanViewReports, rq.StoreID); err != nil {
			return nil, "", err
		}
		if bid, err := s.StoreBusiness(ctx, rq.StoreID); err != nil || bid != rq.BusinessID {
			return nil, "", apperr.ErrNotFound
		}
		stores = []string{rq.StoreID}
	} else if err := s.RequireBusiness(ctx, userID, authz.CanViewReports, rq.BusinessID); err != nil {
		return nil, "", err
	}
	st, err := s.Settings(ctx, s.pool, rq.BusinessID)
	if err != nil {
		return nil, "", err
	}
	docs, err := s.moduleDocuments(ctx, module.ReportFilter{BusinessID: rq.BusinessID, StoreIDs: stores, From: rq.From, To: rq.To})
	return docs, st.Currency, err
}

// moduleDocuments asks every module that is on for its documents (no permission check), oldest first.
func (s *Service) moduleDocuments(ctx context.Context, f module.ReportFilter) ([]module.Document, error) {
	enabled, err := s.enabledModules(ctx, f.BusinessID)
	if err != nil {
		return nil, err
	}
	var docs []module.Document
	for _, m := range s.reg.All() {
		r, ok := m.(module.Reporter)
		if !ok || !slices.Contains(enabled, m.Info().ID) {
			continue
		}
		d, err := r.Documents(ctx, s.pool, f)
		if err != nil {
			return nil, err
		}
		docs = append(docs, d...)
	}
	sort.Slice(docs, func(i, j int) bool { return docs[i].Date.Before(docs[j].Date) })
	return docs, nil
}

// enabledModules lists the IDs of the modules a business has on.
func (s *Service) enabledModules(ctx context.Context, businessID string) ([]string, error) {
	var enabled []string
	rows, err := s.pool.Query(ctx, `SELECT module FROM business_modules WHERE business_id = $1`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var m string
		if err := rows.Scan(&m); err != nil {
			return nil, err
		}
		enabled = append(enabled, m)
	}
	return enabled, rows.Err()
}

type Bucket struct {
	Key     string `json:"key"`
	Name    string `json:"name,omitempty"`
	Count   int    `json:"count"`
	Qty     int64  `json:"qtyMilli,omitempty"`
	Taxable int64  `json:"taxable"`
	Tax     int64  `json:"tax"`
	Total   int64  `json:"total"`
	Cost    int64  `json:"cost,omitempty"`
}

type SalesSummary struct {
	Currency    string   `json:"currency"`
	From        string   `json:"from"`
	To          string   `json:"to"`
	Invoices    int      `json:"invoices"`
	CreditNotes int      `json:"creditNotes"`
	Gross       int64    `json:"gross"`   // invoices total
	Returns     int64    `json:"returns"` // credit notes total (positive)
	Net         int64    `json:"net"`
	Taxable     int64    `json:"taxable"`
	Tax         int64    `json:"tax"`
	Discount    int64    `json:"discount"`
	Charges     int64    `json:"charges"`
	RoundOff    int64    `json:"roundOff"`
	Cost        int64    `json:"cost"`
	AverageBill int64    `json:"averageBill"`
	ByDay       []Bucket `json:"byDay"`
	ByHour      []Bucket `json:"byHour"`
	ByStore     []Bucket `json:"byStore"`
	ByModule    []Bucket `json:"byModule"`
	ByChannel   []Bucket `json:"byChannel"`
	ByStaff     []Bucket `json:"byStaff"`
	ByPayment   []Bucket `json:"byPayment"`
	ByCategory  []Bucket `json:"byCategory"`
	TopItems    []Bucket `json:"topItems"`
}

func add(m map[string]*Bucket, key, name string, sign int64, count int, qty, taxable, tx, total, cost int64) {
	b := m[key]
	if b == nil {
		b = &Bucket{Key: key, Name: name}
		m[key] = b
	}
	b.Count += count
	b.Qty += sign * qty
	b.Taxable += sign * taxable
	b.Tax += sign * tx
	b.Total += sign * total
	b.Cost += sign * cost
}

func sorted(m map[string]*Bucket, byKey bool) []Bucket {
	out := make([]Bucket, 0, len(m))
	for _, b := range m {
		out = append(out, *b)
	}
	sort.Slice(out, func(i, j int) bool {
		if byKey {
			return out[i].Key < out[j].Key
		}
		if out[i].Total != out[j].Total {
			return out[i].Total > out[j].Total
		}
		return out[i].Key < out[j].Key
	})
	return out
}

func (s *Service) location(ctx context.Context, storeID string) (*time.Location, string) {
	var tz, name string
	if err := s.pool.QueryRow(ctx, `SELECT timezone, name FROM stores WHERE id = $1`, storeID).Scan(&tz, &name); err != nil {
		return time.UTC, storeID
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		loc = time.UTC
	}
	return loc, name
}

func (s *Service) userNames(ctx context.Context, ids []string) map[string]string {
	out := map[string]string{}
	rows, err := s.pool.Query(ctx, `SELECT id::text, COALESCE(NULLIF(name, ''), email) FROM users WHERE id::text = ANY($1)`, ids)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id, name string
		if rows.Scan(&id, &name) == nil {
			out[id] = name
		}
	}
	return out
}

// Sales summarises sales and returns over a period, by day, hour, store, module, channel, staff, payment,
// category and item. Days and hours are in each store's time zone.
func (s *Service) Sales(ctx context.Context, userID string, rq ReportQuery) (SalesSummary, error) {
	docs, currency, err := s.documents(ctx, userID, rq)
	if err != nil {
		return SalesSummary{}, err
	}
	r := SalesSummary{Currency: currency, From: rq.From.Format(time.RFC3339), To: rq.To.Format(time.RFC3339)}
	day, hour, store, mod, channel, staff, pay, cat, item :=
		map[string]*Bucket{}, map[string]*Bucket{}, map[string]*Bucket{}, map[string]*Bucket{}, map[string]*Bucket{},
		map[string]*Bucket{}, map[string]*Bucket{}, map[string]*Bucket{}, map[string]*Bucket{}
	locs := map[string]*time.Location{}
	names := map[string]string{}
	var staffIDs []string
	for _, d := range docs {
		loc, ok := locs[d.StoreID]
		if !ok {
			loc, names[d.StoreID] = s.location(ctx, d.StoreID)
			locs[d.StoreID] = loc
		}
		sign, count := int64(1), 1
		if d.Kind == "credit_note" {
			sign, count = -1, 0
			r.CreditNotes++
			r.Returns += d.Total
		} else {
			r.Invoices++
			r.Gross += d.Total
			r.Discount += d.Discount
			r.Charges += d.Charges
		}
		r.RoundOff += sign * d.RoundOff
		var taxable, tx, cost int64
		for _, l := range d.Lines {
			taxable += l.Taxable
			tx += l.Tax
			cost += l.Cost
			key := d.Module + ":" + l.ItemID
			if l.ItemID == "" {
				key = d.Module + ":" + l.Name
			}
			add(item, key, l.Name, sign, count, l.QtyMilli, l.Taxable, l.Tax, l.Total, l.Cost)
			c := l.Category
			if c == "" {
				c = "Uncategorised"
			}
			add(cat, d.Module+":"+c, c, sign, count, l.QtyMilli, l.Taxable, l.Tax, l.Total, l.Cost)
		}
		r.Taxable += sign * taxable
		r.Tax += sign * tx
		r.Cost += sign * cost
		local := d.Date.In(loc)
		add(day, local.Format("2006-01-02"), "", sign, count, 0, taxable, tx, d.Total, cost)
		add(hour, local.Format("15"), "", sign, count, 0, taxable, tx, d.Total, cost)
		add(store, d.StoreID, names[d.StoreID], sign, count, 0, taxable, tx, d.Total, cost)
		add(mod, d.Module, "", sign, count, 0, taxable, tx, d.Total, cost)
		ch := d.Channel
		if ch == "" {
			ch = "counter"
		}
		add(channel, ch, "", sign, count, 0, taxable, tx, d.Total, cost)
		if d.StaffID != "" {
			if _, seen := staff[d.StaffID]; !seen {
				staffIDs = append(staffIDs, d.StaffID)
			}
			add(staff, d.StaffID, "", sign, count, 0, taxable, tx, d.Total, cost)
		}
		for _, p := range d.Payments {
			add(pay, p.Method, "", sign, 1, 0, 0, 0, p.Amount, 0)
		}
	}
	for id, n := range s.userNames(ctx, staffIDs) {
		staff[id].Name = n
	}
	r.Net = r.Gross - r.Returns
	if r.Invoices > 0 {
		r.AverageBill = r.Gross / int64(r.Invoices)
	}
	r.ByDay, r.ByHour = sorted(day, true), sorted(hour, true)
	r.ByStore, r.ByModule, r.ByChannel = sorted(store, false), sorted(mod, false), sorted(channel, false)
	r.ByStaff, r.ByPayment, r.ByCategory = sorted(staff, false), sorted(pay, false), sorted(cat, false)
	r.TopItems = sorted(item, false)
	if len(r.TopItems) > 50 {
		r.TopItems = r.TopItems[:50]
	}
	return r, nil
}

// TaxRow is one rate's (or one tax code's) totals.
type TaxRow struct {
	Key        string       `json:"key"` // rate (e.g. "18%") or HSN/SAC
	Unit       string       `json:"unit,omitempty"`
	QtyMilli   int64        `json:"qtyMilli,omitempty"`
	Taxable    int64        `json:"taxable"`
	Tax        int64        `json:"tax"`
	Total      int64        `json:"total"`
	Components []tax.Amount `json:"components"`
}

type TaxReport struct {
	Currency    string            `json:"currency"`
	Taxable     int64             `json:"taxable"`
	Tax         int64             `json:"tax"`
	ByRate      []TaxRow          `json:"byRate"`
	ByTaxCode   []TaxRow          `json:"byTaxCode"` // HSN/SAC summary
	ByComp      []tax.Amount      `json:"byComponent"`
	B2B         []module.Document `json:"b2b"`            // invoices and credit notes to registered buyers
	B2CInter    []TaxRow          `json:"b2cInterRegion"` // walk-ins from other regions, by place of supply and rate
	CreditNotes int64             `json:"creditNotes"`
}

func rateKey(l module.DocLine) string {
	var bps int
	for _, c := range l.Components {
		bps += c.RateBps
	}
	if bps%100 == 0 {
		return fmt.Sprintf("%d%%", bps/100)
	}
	return fmt.Sprintf("%.2f%%", float64(bps)/100)
}

func addRow(m map[string]*TaxRow, key string, l module.DocLine, sign int64) {
	r := m[key]
	if r == nil {
		r = &TaxRow{Key: key, Unit: l.Unit, Components: []tax.Amount{}}
		m[key] = r
	}
	r.QtyMilli += sign * l.QtyMilli
	r.Taxable += sign * l.Taxable
	r.Tax += sign * l.Tax
	r.Total += sign * l.Total
	comps := make([]tax.Amount, len(l.Components))
	for i, c := range l.Components {
		comps[i] = tax.Amount{Name: c.Name, RateBps: c.RateBps, Amount: sign * c.Amount}
	}
	r.Components = tax.Add(r.Components, comps)
}

func rows(m map[string]*TaxRow) []TaxRow {
	out := make([]TaxRow, 0, len(m))
	for _, r := range m {
		out = append(out, *r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

// Tax builds the tax report: by rate, by HSN/SAC, by component, B2B documents, inter-region B2C. Credit notes
// are taken off.
func (s *Service) Tax(ctx context.Context, userID string, rq ReportQuery) (TaxReport, error) {
	docs, currency, err := s.documents(ctx, userID, rq)
	if err != nil {
		return TaxReport{}, err
	}
	r := TaxReport{Currency: currency, ByComp: []tax.Amount{}, B2B: []module.Document{}}
	byRate, byCode, b2c := map[string]*TaxRow{}, map[string]*TaxRow{}, map[string]*TaxRow{}
	for _, d := range docs {
		sign := int64(1)
		if d.Kind == "credit_note" {
			sign = -1
			r.CreditNotes += d.Total
		}
		if d.CustomerTaxID != "" {
			r.B2B = append(r.B2B, d)
		}
		for _, l := range d.Lines {
			r.Taxable += sign * l.Taxable
			r.Tax += sign * l.Tax
			addRow(byRate, rateKey(l), l, sign)
			code := l.TaxCode
			if code == "" {
				code = "(none)"
			}
			addRow(byCode, code+"|"+l.Unit+"|"+rateKey(l), l, sign)
			comps := make([]tax.Amount, len(l.Components))
			for i, c := range l.Components {
				comps[i] = tax.Amount{Name: c.Name, RateBps: c.RateBps, Amount: sign * c.Amount}
			}
			r.ByComp = tax.Add(r.ByComp, comps)
			if d.CustomerTaxID == "" && tax.InterRegion(d.SellerRegion, d.PlaceOfSupply) {
				addRow(b2c, d.PlaceOfSupply+"|"+rateKey(l), l, sign)
			}
		}
	}
	r.ByRate, r.ByTaxCode, r.B2CInter = rows(byRate), rows(byCode), rows(b2c)
	for i := range r.ByTaxCode {
		r.ByTaxCode[i].Key = strings.SplitN(r.ByTaxCode[i].Key, "|", 2)[0]
	}
	return r, nil
}

// DocumentsCSV writes every invoice and credit note line in the period as CSV (for accountants and Tally import).
func (s *Service) DocumentsCSV(ctx context.Context, userID string, rq ReportQuery, w io.Writer) error {
	docs, _, err := s.documents(ctx, userID, rq)
	if err != nil {
		return err
	}
	cw := csv.NewWriter(w)
	_ = cw.Write([]string{"date", "module", "kind", "number", "store", "channel", "customer", "customer_tax_id", "place_of_supply",
		"original_number", "item", "category", "tax_code", "unit", "quantity", "taxable", "tax", "line_total", "components",
		"bill_discount", "bill_charges", "bill_round_off", "bill_total", "payments"})
	for _, d := range docs {
		pays := make([]string, len(d.Payments))
		for i, p := range d.Payments {
			pays[i] = p.Method + ":" + minor(p.Amount)
		}
		for i, l := range d.Lines {
			comps := make([]string, len(l.Components))
			for j, c := range l.Components {
				comps[j] = fmt.Sprintf("%s %s%%=%s", c.Name, bps(c.RateBps), minor(c.Amount))
			}
			bill := []string{"", "", "", "", ""}
			if i == 0 {
				bill = []string{minor(d.Discount), minor(d.Charges), minor(d.RoundOff), minor(d.Total), strings.Join(pays, " ")}
			}
			_ = cw.Write(append([]string{d.Date.UTC().Format(time.RFC3339), d.Module, d.Kind, d.No, d.StoreID, d.Channel,
				d.CustomerName, d.CustomerTaxID, d.PlaceOfSupply, d.OriginalNo, l.Name, l.Category, l.TaxCode, l.Unit,
				fmt.Sprintf("%.3f", float64(l.QtyMilli)/1000), minor(l.Taxable), minor(l.Tax), minor(l.Total),
				strings.Join(comps, "; ")}, bill...))
		}
	}
	cw.Flush()
	return cw.Error()
}

func minor(n int64) string {
	sign := ""
	if n < 0 {
		sign, n = "-", -n
	}
	return fmt.Sprintf("%s%d.%02d", sign, n/100, n%100)
}

func bps(n int) string {
	if n%100 == 0 {
		return fmt.Sprint(n / 100)
	}
	return fmt.Sprintf("%.2f", float64(n)/100)
}
