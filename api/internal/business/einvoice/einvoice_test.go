package einvoice

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

func TestZatcaQR(t *testing.T) {
	at := time.Date(2022, 4, 25, 15, 30, 0, 0, time.UTC)
	got := ZatcaQR("Bobs Records", "310122393500003", at, 100000, 15000, "SAR")
	raw, err := base64.StdEncoding.DecodeString(got)
	if err != nil {
		t.Fatal(err)
	}
	var want []byte
	for i, v := range []string{"Bobs Records", "310122393500003", "2022-04-25T15:30:00Z", "1000.00", "150.00"} {
		want = append(append(want, byte(i+1), byte(len(v))), v...)
	}
	if string(raw) != string(want) {
		t.Fatalf("tlv = %q", raw)
	}
	// The example in ZATCA's QR guideline.
	if got != "AQxCb2JzIFJlY29yZHMCDzMxMDEyMjM5MzUwMDAwMwMUMjAyMi0wNC0yNVQxNTozMDowMFoEBzEwMDAuMDAFBjE1MC4wMA==" {
		t.Fatalf("qr = %s", got)
	}
}

func doc() Request {
	return Request{
		Seller:   Party{Name: "Kochi Mart", TaxID: "32ABCDE1234F1Z5", Region: "32", Address: "MG Road, Kochi 682016"},
		Buyer:    Party{Name: "Hotel Blue", TaxID: "29AAACB1234C1Z2", Region: "29", Address: "Bengaluru 560001"},
		Currency: "INR",
		Doc: module.Document{Kind: "invoice", No: "MAIN-12", Date: time.Date(2026, 2, 10, 10, 0, 0, 0, time.UTC), Total: 11800,
			PlaceOfSupply: "29", Lines: []module.DocLine{{Name: "Rice 5kg", TaxCode: "1006", Unit: "each", QtyMilli: 2000, Taxable: 10000,
				Tax: 1800, Total: 11800, Components: []tax.Amount{{Name: "IGST", RateBps: 1800, Amount: 1800}}}}},
	}
}

func TestIRNAndPayload(t *testing.T) {
	r := doc()
	if FinancialYear(r.Doc.Date) != "2025-26" || FinancialYear(time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC)) != "2026-27" {
		t.Fatal("financial year")
	}
	if len(IRN(r.Seller.TaxID, r.Doc)) != 64 || IRN(r.Seller.TaxID, r.Doc) == IRN("32ABCDE1234F1Z6", r.Doc) {
		t.Fatal("irn")
	}
	p, _ := json.Marshal(Payload(r))
	var back struct {
		DocDtls   struct{ Typ, No, Dt string }
		BuyerDtls struct {
			Pos string
			Pin json.Number
		}
		ItemList []struct {
			Qty, UnitPrice, IgstAmt, GstRt json.Number
			Unit                           string
		}
		ValDtls struct{ TotInvVal, IgstVal json.Number }
	}
	if err := json.Unmarshal(p, &back); err != nil {
		t.Fatal(err)
	}
	it := back.ItemList[0]
	if back.DocDtls.Typ != "INV" || back.DocDtls.Dt != "10/02/2026" || back.BuyerDtls.Pos != "29" || back.BuyerDtls.Pin != "560001" ||
		it.Qty != "2.000" || it.UnitPrice != "50.00" || it.IgstAmt != "18.00" || it.GstRt != "18.00" || it.Unit != "NOS" ||
		back.ValDtls.TotInvVal != "118.00" {
		t.Fatalf("payload = %s", p)
	}
}

func TestSandbox(t *testing.T) {
	r := doc()
	sb := Sandbox{}
	res, err := sb.Generate(context.Background(), r)
	if err != nil || res.IRN != IRN(r.Seller.TaxID, r.Doc) || res.SignedQR == "" || len(res.AckNo) != 15 {
		t.Fatalf("%+v %v", res, err)
	}
	r.Buyer.TaxID = ""
	if _, err := sb.Generate(context.Background(), r); err == nil {
		t.Fatal("B2C accepted")
	}
	ewb, err := sb.EWayBill(context.Background(), doc(), res.IRN, EWayInput{DistanceKm: 450})
	if err != nil || ewb.ValidUntil.Sub(ewb.Date) != 72*time.Hour {
		t.Fatalf("%+v %v", ewb, err)
	}
}

func TestGSP(t *testing.T) {
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("gstin") != "32ABCDE1234F1Z5" || r.URL.Path != "/eicore/v1.03/Invoice" {
			w.WriteHeader(400)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&got)
		_, _ = w.Write([]byte(`{"Status":"1","Data":"{\"Irn\":\"abc\",\"AckNo\":112010000000001,\"AckDt\":\"2026-02-10 15:31:00\",\"SignedQRCode\":\"jwt\"}"}`))
	}))
	defer srv.Close()
	res, err := GSP{BaseURL: srv.URL}.Generate(context.Background(), doc())
	if err != nil || res.IRN != "abc" || res.AckNo != "112010000000001" || res.SignedQR != "jwt" || got["Version"] != "1.1" {
		t.Fatalf("%+v %v %v", res, err, got)
	}
}
