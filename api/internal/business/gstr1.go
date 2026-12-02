package business

import (
	"context"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// GSTR-1 in the shape of the GST portal's offline JSON (sections b2b, b2cl, b2cs, cdnr, hsn). It is a starting
// point for the accountant: check it in the offline tool before filing. Amounts are rupees, rates percent.

const b2clLimit = 100000_00 // inter-state B2C invoices above ₹1 lakh go invoice by invoice (b2cl)

type gstItem struct {
	Num    int `json:"num"`
	ItmDet struct {
		Txval float64 `json:"txval"`
		Rt    float64 `json:"rt"`
		Iamt  float64 `json:"iamt"`
		Camt  float64 `json:"camt"`
		Samt  float64 `json:"samt"`
		Csamt float64 `json:"csamt"`
	} `json:"itm_det"`
}

type gstInvoice struct {
	Inum   string    `json:"inum,omitempty"`
	Idt    string    `json:"idt,omitempty"`
	NtNum  string    `json:"nt_num,omitempty"`
	NtDt   string    `json:"nt_dt,omitempty"`
	Ntty   string    `json:"ntty,omitempty"`
	Val    float64   `json:"val"`
	Pos    string    `json:"pos"`
	Rchrg  string    `json:"rchrg,omitempty"`
	InvTyp string    `json:"inv_typ,omitempty"`
	Itms   []gstItem `json:"itms"`
}

type gstParty struct {
	Ctin string       `json:"ctin,omitempty"`
	Pos  string       `json:"pos,omitempty"`
	Inv  []gstInvoice `json:"inv,omitempty"`
	Nt   []gstInvoice `json:"nt,omitempty"`
}

type gstB2CS struct {
	SplyTy string  `json:"sply_ty"`
	Pos    string  `json:"pos"`
	Typ    string  `json:"typ"`
	Rt     float64 `json:"rt"`
	Txval  float64 `json:"txval"`
	Iamt   float64 `json:"iamt"`
	Camt   float64 `json:"camt"`
	Samt   float64 `json:"samt"`
	Csamt  float64 `json:"csamt"`
}

type gstHSN struct {
	Num   int     `json:"num"`
	HsnSc string  `json:"hsn_sc"`
	Uqc   string  `json:"uqc"`
	Qty   float64 `json:"qty"`
	Rt    float64 `json:"rt"`
	Txval float64 `json:"txval"`
	Iamt  float64 `json:"iamt"`
	Camt  float64 `json:"camt"`
	Samt  float64 `json:"samt"`
	Csamt float64 `json:"csamt"`
}

type GSTR1 struct {
	Gstin string     `json:"gstin"`
	Fp    string     `json:"fp"` // MMYYYY
	B2B   []gstParty `json:"b2b"`
	B2CL  []gstParty `json:"b2cl"`
	B2CS  []gstB2CS  `json:"b2cs"`
	CDNR  []gstParty `json:"cdnr"`
	HSN   struct {
		Data []gstHSN `json:"data"`
	} `json:"hsn"`
}

func rupees(n int64) float64 { return math.Round(float64(n)) / 100 }

// split sorts a line's components into IGST, CGST, SGST/UTGST and cess, and its combined GST rate.
func split(l module.DocLine) (rt float64, i, c, s, cess int64) {
	var bps int
	for _, comp := range l.Components {
		n := strings.ToUpper(comp.Name)
		switch {
		case strings.Contains(n, "IGST"):
			i += comp.Amount
			bps += comp.RateBps
		case strings.Contains(n, "CGST"):
			c += comp.Amount
			bps += comp.RateBps
		case strings.Contains(n, "SGST"), strings.Contains(n, "UTGST"):
			s += comp.Amount
			bps += comp.RateBps
		case strings.Contains(n, "CESS"):
			cess += comp.Amount
		default:
			bps += comp.RateBps
			if l.Tax != 0 {
				i += comp.Amount
			}
		}
	}
	return float64(bps) / 100, i, c, s, cess
}

func items(d module.Document) []gstItem {
	byRate := map[float64]*gstItem{}
	var keys []float64
	for _, l := range d.Lines {
		rt, i, c, s, cess := split(l)
		it := byRate[rt]
		if it == nil {
			it = &gstItem{}
			it.ItmDet.Rt = rt
			byRate[rt] = it
			keys = append(keys, rt)
		}
		it.ItmDet.Txval += rupees(l.Taxable)
		it.ItmDet.Iamt += rupees(i)
		it.ItmDet.Camt += rupees(c)
		it.ItmDet.Samt += rupees(s)
		it.ItmDet.Csamt += rupees(cess)
	}
	sort.Float64s(keys)
	out := make([]gstItem, 0, len(keys))
	for n, k := range keys {
		it := *byRate[k]
		it.Num = n + 1
		out = append(out, it)
	}
	return out
}

// uqc maps our units to GST unit quantity codes.
func uqc(unit string) string {
	switch strings.ToLower(unit) {
	case "kg":
		return "KGS"
	case "g":
		return "GMS"
	case "l":
		return "LTR"
	case "ml":
		return "MLT"
	case "", "each", "plate", "portion":
		return "NOS"
	}
	return "OTH"
}

// GSTR1 builds the return for one month (from = first day, to = first day of the next month).
func (s *Service) GSTR1(ctx context.Context, userID string, rq ReportQuery) (GSTR1, error) {
	docs, _, err := s.documents(ctx, userID, rq)
	if err != nil {
		return GSTR1{}, err
	}
	var out GSTR1
	if err := s.pool.QueryRow(ctx, `SELECT tax_id, country FROM businesses WHERE id = $1`, rq.BusinessID).Scan(&out.Gstin, new(string)); err != nil {
		return out, err
	}
	if rq.StoreID != "" {
		var storeGstin string
		if err := s.pool.QueryRow(ctx, `SELECT tax_id FROM stores WHERE id = $1`, rq.StoreID).Scan(&storeGstin); err == nil && storeGstin != "" {
			out.Gstin = storeGstin
		}
	}
	if out.Gstin == "" {
		return out, apperr.Invalidf("taxId", "set the business GSTIN first")
	}
	out.Fp = rq.From.Format("012006")
	b2b, b2cl, cdnr := map[string]*gstParty{}, map[string]*gstParty{}, map[string]*gstParty{}
	b2cs := map[string]*gstB2CS{}
	hsn := map[string]*gstHSN{}
	date := func(t time.Time) string { return t.Format("02-01-2006") }
	for _, d := range docs {
		pos := d.PlaceOfSupply
		if pos == "" {
			pos = d.SellerRegion
		}
		credit := d.Kind == "credit_note"
		sign := 1.0
		if credit {
			sign = -1
		}
		switch {
		case d.CustomerTaxID != "" && !credit:
			p := b2b[d.CustomerTaxID]
			if p == nil {
				p = &gstParty{Ctin: d.CustomerTaxID}
				b2b[d.CustomerTaxID] = p
			}
			p.Inv = append(p.Inv, gstInvoice{Inum: d.No, Idt: date(d.Date), Val: rupees(d.Total), Pos: pos, Rchrg: "N", InvTyp: "R", Itms: items(d)})
		case d.CustomerTaxID != "" && credit:
			p := cdnr[d.CustomerTaxID]
			if p == nil {
				p = &gstParty{Ctin: d.CustomerTaxID}
				cdnr[d.CustomerTaxID] = p
			}
			p.Nt = append(p.Nt, gstInvoice{NtNum: d.No, NtDt: date(d.Date), Ntty: "C", Val: rupees(d.Total), Pos: pos, Itms: items(d)})
		case !credit && pos != d.SellerRegion && d.Total > b2clLimit:
			p := b2cl[pos]
			if p == nil {
				p = &gstParty{Pos: pos}
				b2cl[pos] = p
			}
			p.Inv = append(p.Inv, gstInvoice{Inum: d.No, Idt: date(d.Date), Val: rupees(d.Total), Itms: items(d)})
		default:
			sply := "INTRA"
			if pos != d.SellerRegion && pos != "" && d.SellerRegion != "" {
				sply = "INTER"
			}
			for _, it := range items(d) {
				key := sply + pos + "|" + ftoa(it.ItmDet.Rt)
				b := b2cs[key]
				if b == nil {
					b = &gstB2CS{SplyTy: sply, Pos: pos, Typ: "OE", Rt: it.ItmDet.Rt}
					b2cs[key] = b
				}
				b.Txval += sign * it.ItmDet.Txval
				b.Iamt += sign * it.ItmDet.Iamt
				b.Camt += sign * it.ItmDet.Camt
				b.Samt += sign * it.ItmDet.Samt
				b.Csamt += sign * it.ItmDet.Csamt
			}
		}
		for _, l := range d.Lines {
			rt, i, c, st, cess := split(l)
			key := l.TaxCode + "|" + uqc(l.Unit) + "|" + ftoa(rt)
			h := hsn[key]
			if h == nil {
				h = &gstHSN{HsnSc: l.TaxCode, Uqc: uqc(l.Unit), Rt: rt}
				hsn[key] = h
			}
			h.Qty += sign * float64(l.QtyMilli) / 1000
			h.Txval += sign * rupees(l.Taxable)
			h.Iamt += sign * rupees(i)
			h.Camt += sign * rupees(c)
			h.Samt += sign * rupees(st)
			h.Csamt += sign * rupees(cess)
		}
	}
	out.B2B, out.B2CL, out.CDNR = parties(b2b), parties(b2cl), parties(cdnr)
	out.B2CS = []gstB2CS{}
	for _, k := range sortedKeys(b2cs) {
		b := *b2cs[k]
		b.Txval, b.Iamt, b.Camt, b.Samt, b.Csamt = round2(b.Txval), round2(b.Iamt), round2(b.Camt), round2(b.Samt), round2(b.Csamt)
		out.B2CS = append(out.B2CS, b)
	}
	out.HSN.Data = []gstHSN{}
	for n, k := range sortedKeys(hsn) {
		h := *hsn[k]
		h.Num = n + 1
		h.Qty = math.Round(h.Qty*1000) / 1000
		h.Txval, h.Iamt, h.Camt, h.Samt, h.Csamt = round2(h.Txval), round2(h.Iamt), round2(h.Camt), round2(h.Samt), round2(h.Csamt)
		out.HSN.Data = append(out.HSN.Data, h)
	}
	return out, nil
}

func round2(f float64) float64 { return math.Round(f*100) / 100 }

func ftoa(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

func parties(m map[string]*gstParty) []gstParty {
	out := []gstParty{}
	for _, k := range sortedKeys(m) {
		out = append(out, *m[k])
	}
	return out
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
