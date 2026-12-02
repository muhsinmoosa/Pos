// Package tax works out tax for any country. A Rate is a named set of components: India's GST 18% is CGST 9% +
// SGST 9% inside the seller's state and IGST 18% across states; UK VAT 20% or a US sales tax is one component.
// Amounts are int64 minor units, rates basis points, rounding half away from zero (money.DivRound).
package tax

import (
	"encoding/json"
	"strings"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/money"
)

type Component struct {
	Name    string `json:"name"`
	RateBps int    `json:"rateBps"`
}

// Rate is what an item is taxed at. Inter is used instead of Components when the buyer is in another region (and
// Inter is set).
type Rate struct {
	ID         string      `json:"id"`
	Name       string      `json:"name"`
	Components []Component `json:"components"`
	Inter      []Component `json:"interComponents"`
	Archived   bool        `json:"archived"`
}

// Legacy is the rate of an item that only has a single rate in basis points (no tax rate chosen).
func Legacy(bps int) Rate {
	if bps == 0 {
		return Rate{Name: "No tax"}
	}
	return Rate{Name: "Tax", Components: []Component{{Name: "Tax", RateBps: bps}}}
}

// TotalBps is the combined rate that applies.
func (r Rate) TotalBps(interRegion bool) int {
	n := 0
	for _, c := range r.pick(interRegion) {
		n += c.RateBps
	}
	return n
}

func (r Rate) pick(interRegion bool) []Component {
	if interRegion && len(r.Inter) > 0 {
		return r.Inter
	}
	return r.Components
}

// Amount is one component's tax on a line.
type Amount struct {
	Name    string `json:"name"`
	RateBps int    `json:"rateBps"`
	Amount  int64  `json:"amount"`
}

// Result is the tax on one amount.
type Result struct {
	Taxable    int64    `json:"taxable"` // amount before tax
	Tax        int64    `json:"tax"`
	Total      int64    `json:"total"`
	Components []Amount `json:"components"`
}

// Compute taxes an amount. With tax-inclusive prices the tax is taken out of the amount (total = amount) and split
// across the components in proportion; otherwise each component is added on top.
func Compute(amount int64, r Rate, inclusive, interRegion bool) Result {
	comps := r.pick(interRegion)
	sum := int64(r.TotalBps(interRegion))
	res := Result{Components: make([]Amount, 0, len(comps))}
	if inclusive {
		res.Tax, res.Total = money.Tax(amount, int(sum), true)
		res.Taxable = amount - res.Tax
		left := res.Tax
		for i, c := range comps {
			a := left
			if i < len(comps)-1 {
				a = money.DivRound(res.Tax*int64(c.RateBps), sum)
				left -= a
			}
			res.Components = append(res.Components, Amount{Name: c.Name, RateBps: c.RateBps, Amount: a})
		}
		return res
	}
	res.Taxable = amount
	for _, c := range comps {
		a := money.DivRound(amount*int64(c.RateBps), 10000)
		res.Tax += a
		res.Components = append(res.Components, Amount{Name: c.Name, RateBps: c.RateBps, Amount: a})
	}
	res.Total = amount + res.Tax
	return res
}

// Add sums component amounts by name and rate (for a bill's tax summary).
func Add(into []Amount, more []Amount) []Amount {
	for _, m := range more {
		found := false
		for i := range into {
			if into[i].Name == m.Name && into[i].RateBps == m.RateBps {
				into[i].Amount += m.Amount
				found = true
				break
			}
		}
		if !found {
			into = append(into, m)
		}
	}
	return into
}

// InterRegion says whether a sale crosses regions: both sides must know their region and differ.
func InterRegion(sellerRegion, buyerRegion string) bool {
	return sellerRegion != "" && buyerRegion != "" && !strings.EqualFold(sellerRegion, buyerRegion)
}

// Clean checks components for storage.
func Clean(field string, comps []Component, required bool) ([]Component, error) {
	if len(comps) == 0 {
		if required {
			return nil, apperr.Invalidf(field, "add at least one component (use 0% for exempt)")
		}
		return nil, nil
	}
	if len(comps) > 6 {
		return nil, apperr.Invalidf(field, "at most 6 components")
	}
	out := make([]Component, 0, len(comps))
	for _, c := range comps {
		c.Name = strings.TrimSpace(c.Name)
		if c.Name == "" || len(c.Name) > 30 {
			return nil, apperr.Invalidf(field, "each component needs a name (up to 30 characters)")
		}
		if c.RateBps < 0 || c.RateBps > 10000 {
			return nil, apperr.Invalidf(field, "rates are 0–100%")
		}
		out = append(out, c)
	}
	return out, nil
}

// JSON encodes components for a jsonb column (nil stays SQL NULL).
func JSON(comps []Component) []byte {
	if comps == nil {
		return nil
	}
	b, _ := json.Marshal(comps)
	return b
}

// Preset is a starting set of rates for a country.
type Preset struct {
	Country    string `json:"country"`
	TaxIDLabel string `json:"taxIdLabel"`
	Inclusive  bool   `json:"pricesIncludeTax"`
	Rates      []Rate `json:"rates"`
}

func gst(pct int) Rate {
	bps := pct * 100
	name := "GST " + itoa(pct) + "%"
	if pct == 0 {
		return Rate{Name: "GST exempt (0%)", Components: []Component{{"CGST", 0}, {"SGST", 0}}, Inter: []Component{{"IGST", 0}}}
	}
	return Rate{Name: name, Components: []Component{{"CGST", bps / 2}, {"SGST", bps / 2}}, Inter: []Component{{"IGST", bps}}}
}

func single(label string, pct10 int) Rate { // pct10 = percent × 10 (75 = 7.5%)
	whole, frac := pct10/10, pct10%10
	pct := itoa(whole)
	if frac != 0 {
		pct += "." + itoa(frac)
	}
	return Rate{Name: label + " " + pct + "%", Components: []Component{{label, pct10 * 10}}}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

// Presets lists the countries with ready-made rates. Any other country starts with a single "Tax" rate the
// business edits.
func Presets() []Preset {
	return []Preset{
		// Slabs since the September 2025 GST rationalisation. Businesses add others (3% gold…) themselves.
		{Country: "IN", TaxIDLabel: "GSTIN", Inclusive: true, Rates: []Rate{gst(0), gst(5), gst(18), gst(40)}},
		{Country: "GB", TaxIDLabel: "VAT No", Inclusive: true, Rates: []Rate{single("VAT", 0), single("VAT", 50), single("VAT", 200)}},
		{Country: "AE", TaxIDLabel: "TRN", Inclusive: true, Rates: []Rate{single("VAT", 0), single("VAT", 50)}},
		{Country: "SA", TaxIDLabel: "VAT No", Inclusive: true, Rates: []Rate{single("VAT", 0), single("VAT", 150)}},
		{Country: "AU", TaxIDLabel: "ABN", Inclusive: true, Rates: []Rate{single("GST", 0), single("GST", 100)}},
		{Country: "NZ", TaxIDLabel: "GST No", Inclusive: true, Rates: []Rate{single("GST", 0), single("GST", 150)}},
		{Country: "SG", TaxIDLabel: "GST Reg No", Inclusive: true, Rates: []Rate{single("GST", 0), single("GST", 90)}},
		{Country: "MY", TaxIDLabel: "SST No", Inclusive: false, Rates: []Rate{single("SST", 0), single("SST", 60), single("SST", 80), single("SST", 100)}},
		{Country: "US", TaxIDLabel: "EIN", Inclusive: false, Rates: []Rate{single("Sales tax", 0), single("Sales tax", 75)}},
		{Country: "CA", TaxIDLabel: "BN", Inclusive: false, Rates: []Rate{single("GST", 50),
			{Name: "HST 13%", Components: []Component{{"HST", 1300}}}}},
	}
}

// PresetFor returns a country's preset, or a generic one.
func PresetFor(country string) Preset {
	for _, p := range Presets() {
		if p.Country == strings.ToUpper(country) {
			return p
		}
	}
	return Preset{Country: strings.ToUpper(country), TaxIDLabel: "Tax ID", Inclusive: true,
		Rates: []Rate{{Name: "No tax", Components: []Component{{"Tax", 0}}}, single("Tax", 100)}}
}
