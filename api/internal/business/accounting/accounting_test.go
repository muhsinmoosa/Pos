package accounting

import (
	"bytes"
	"encoding/xml"
	"strings"
	"testing"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

func TestBuildBalancesAndWrites(t *testing.T) {
	at := time.Date(2026, 12, 3, 6, 0, 0, 0, time.UTC)
	gst := []tax.Amount{{Name: "CGST", RateBps: 250, Amount: 250}, {Name: "SGST", RateBps: 250, Amount: 250}}
	docs := []module.Document{
		{Module: "retail", Kind: "invoice", No: "A-1", Date: at, Total: 10600, RoundOff: 0, Charges: 100,
			Lines:    []module.DocLine{{Name: "Tea", Taxable: 10000, Tax: 500, Total: 10500, Components: gst}},
			Payments: []module.DocPayment{{Method: "cash", Amount: 6000}, {Method: "account", Amount: 4600}}, CustomerName: "Asha & Co"},
		{Module: "retail", Kind: "credit_note", No: "R-1", OriginalNo: "A-1", Date: at.Add(time.Hour), Total: 10500,
			Lines:    []module.DocLine{{Name: "Tea", Taxable: 10000, Tax: 500, Total: 10500, Components: gst}},
			Payments: []module.DocPayment{{Method: "cash", Amount: 10500}}},
	}
	vs := Build(docs, []Receipt{{Date: at.Add(2 * time.Hour), No: "D-1", Customer: "Asha & Co", Method: "upi", Amount: 4600}},
		Ledgers{"sales": "Sales GST", "tax:CGST": "CGST Payable"})
	if len(vs) != 3 {
		t.Fatalf("%d vouchers", len(vs))
	}
	for _, v := range vs {
		var sum int64
		for _, e := range v.Entries {
			sum += e.Amount
		}
		if sum != 0 {
			t.Errorf("%s %s does not balance: %+v", v.Type, v.No, v.Entries)
		}
	}
	sale := vs[0]
	want := map[string]int64{"Sales GST": -10000, "CGST Payable": -250, "Output SGST": -250, "Service Charges": -100, "Cash": 6000, "Asha & Co": 4600}
	for _, e := range sale.Entries {
		if want[e.Ledger] != e.Amount {
			t.Errorf("sale %s = %d", e.Ledger, e.Amount)
		}
	}
	if vs[1].Type != "Credit Note" || vs[1].Entries[0].Ledger != "Sales Returns" || vs[1].Entries[0].Amount != 10000 {
		t.Errorf("credit note %+v", vs[1])
	}
	var x bytes.Buffer
	if err := WriteTally(&x, "Kochi Mart", "INR", vs, time.UTC); err != nil {
		t.Fatal(err)
	}
	if err := xml.Unmarshal(x.Bytes(), new(struct{})); err != nil {
		t.Fatalf("not XML: %v", err)
	}
	s := x.String()
	if !strings.Contains(s, "<LEDGERNAME>Asha &amp; Co</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-46.00</AMOUNT>") ||
		!strings.Contains(s, "<DATE>20261203</DATE>") || !strings.Contains(s, `VCHTYPE="Receipt"`) {
		t.Fatalf("%s", s)
	}
	var c bytes.Buffer
	_ = WriteCSV(&c, "INR", vs, time.UTC)
	if !strings.Contains(c.String(), "2026-12-03,Sales,A-1,Asha & Co,Cash,60.00,,") {
		t.Fatalf("%s", c.String())
	}
}
