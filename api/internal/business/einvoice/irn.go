package einvoice

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/business/minor"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

var ist = time.FixedZone("IST", 5*3600+1800)

// FinancialYear is India's April–March year of a date, e.g. "2026-27".
func FinancialYear(t time.Time) string {
	t = t.In(ist)
	y := t.Year()
	if t.Month() < time.April {
		y--
	}
	return fmt.Sprintf("%d-%02d", y, (y+1)%100)
}

// DocType is the IRP document type: INV for an invoice, CRN for a credit note.
func DocType(d module.Document) string {
	if d.Kind == "credit_note" {
		return "CRN"
	}
	return "INV"
}

// IRN is the Invoice Reference Number the IRP gives: SHA-256 of seller GSTIN, financial year, document type and
// number. The sandbox uses the same formula, so a document always gets the same IRN.
func IRN(sellerTaxID string, d module.Document) string {
	sum := sha256.Sum256([]byte(sellerTaxID + FinancialYear(d.Date) + DocType(d) + d.No))
	return hex.EncodeToString(sum[:])
}

var pinRe = regexp.MustCompile(`\b[1-9][0-9]{5}\b`)

func dec(n int64, currency string) json.Number { return json.Number(minor.Format(n, currency)) }

func compAmount(l module.DocLine, names ...string) int64 {
	var n int64
	for _, c := range l.Components {
		for _, name := range names {
			if strings.EqualFold(c.Name, name) {
				n += c.Amount
			}
		}
	}
	return n
}

func gstRate(l module.DocLine) json.Number {
	bps := 0
	for _, c := range l.Components {
		if !strings.EqualFold(c.Name, "cess") {
			bps += c.RateBps
		}
	}
	return json.Number(minor.FormatDigits(int64(bps), 2))
}

func party(p Party, pos string) map[string]any {
	addr := p.Address
	if addr == "" {
		addr = p.Name
	}
	m := map[string]any{"Gstin": p.TaxID, "LglNm": firstNonEmpty(p.LegalName, p.Name), "TrdNm": p.Name, "Addr1": truncate(addr, 100),
		"Loc": truncate(lastPart(addr), 50), "Stcd": p.Region}
	if pin := pinRe.FindString(p.Address); pin != "" {
		m["Pin"] = json.Number(pin)
	}
	if pos != "" {
		m["Pos"] = pos
	}
	return m
}

func firstNonEmpty(s ...string) string {
	for _, v := range s {
		if v != "" {
			return v
		}
	}
	return ""
}

func truncate(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

func lastPart(addr string) string {
	parts := strings.Split(addr, ",")
	return strings.TrimSpace(pinRe.ReplaceAllString(parts[len(parts)-1], ""))
}

// Payload builds the IRP e-invoice JSON (schema 1.1) for a document.
func Payload(r Request) map[string]any {
	d, cur := r.Doc, r.Currency
	items := []map[string]any{}
	var ass, cgst, sgst, igst, cess, other int64
	for i, l := range d.Lines {
		qty := l.QtyMilli
		if qty == 0 {
			qty = 1000
		}
		c, s, ig, ce := compAmount(l, "CGST"), compAmount(l, "SGST", "UTGST"), compAmount(l, "IGST"), compAmount(l, "Cess")
		ass += l.Taxable
		cgst, sgst, igst, cess = cgst+c, sgst+s, igst+ig, cess+ce
		unit := strings.ToUpper(l.Unit)
		if unit == "" || unit == "EACH" {
			unit = "NOS"
		}
		service := "N"
		if strings.HasPrefix(l.TaxCode, "99") {
			service = "Y" // SAC codes start with 99
		}
		items = append(items, map[string]any{
			"SlNo": fmt.Sprint(i + 1), "PrdDesc": truncate(l.Name, 300), "IsServc": service, "HsnCd": l.TaxCode,
			"Qty": json.Number(minor.FormatDigits(qty, 3)), "Unit": unit,
			"UnitPrice": dec(l.Taxable*1000/qty, cur), "TotAmt": dec(l.Taxable, cur), "AssAmt": dec(l.Taxable, cur),
			"GstRt": gstRate(l), "CgstAmt": dec(c, cur), "SgstAmt": dec(s, cur), "IgstAmt": dec(ig, cur), "CesAmt": dec(ce, cur),
			"TotItemVal": dec(l.Total, cur),
		})
	}
	var linesTotal int64
	for _, l := range d.Lines {
		linesTotal += l.Total
	}
	other = d.Total - linesTotal - d.RoundOff // charges not in the lines
	return map[string]any{
		"Version":    "1.1",
		"TranDtls":   map[string]any{"TaxSch": "GST", "SupTyp": "B2B", "RegRev": "N", "IgstOnIntra": "N"},
		"DocDtls":    map[string]any{"Typ": DocType(d), "No": d.No, "Dt": d.Date.In(ist).Format("02/01/2006")},
		"SellerDtls": party(r.Seller, ""),
		"BuyerDtls":  party(r.Buyer, firstNonEmpty(d.PlaceOfSupply, r.Buyer.Region)),
		"ItemList":   items,
		"ValDtls": map[string]any{"AssVal": dec(ass, cur), "CgstVal": dec(cgst, cur), "SgstVal": dec(sgst, cur), "IgstVal": dec(igst, cur),
			"CesVal": dec(cess, cur), "OthChrg": dec(other, cur), "RndOffAmt": dec(d.RoundOff, cur), "TotInvVal": dec(d.Total, cur)},
	}
}

// qrData is what the IRP signs into the QR code.
func qrData(r Request, irn string, at time.Time) string {
	d := r.Doc
	main := ""
	if len(d.Lines) > 0 {
		main = d.Lines[0].TaxCode
	}
	raw, _ := json.Marshal(map[string]any{"SellerGstin": r.Seller.TaxID, "BuyerGstin": r.Buyer.TaxID, "DocNo": d.No, "DocTyp": DocType(d),
		"DocDt": d.Date.In(ist).Format("02/01/2006"), "TotInvVal": dec(d.Total, r.Currency), "ItemCnt": len(d.Lines), "MainHsnCode": main,
		"Irn": irn, "IrnDt": at.In(ist).Format("2006-01-02 15:04:05")})
	return string(raw)
}

func unsignedJWT(claims map[string]any) string {
	enc := base64.RawURLEncoding
	head, _ := json.Marshal(map[string]string{"alg": "none", "typ": "JWT"})
	body, _ := json.Marshal(claims)
	return enc.EncodeToString(head) + "." + enc.EncodeToString(body) + ".sandbox"
}
