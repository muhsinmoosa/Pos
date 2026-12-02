package apitest

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

// Retail with the Phase 1 core: tax rates and place of supply, customers and credit, approvals, round-off, shifts,
// credit notes and the core reports.

type taxAmt struct {
	Name    string
	RateBps int
	Amount  int64
}

type retailSale struct {
	ID            string
	ReceiptNo     string
	Status        string
	CustomerID    *string
	CustomerName  string
	CustomerTaxID string
	PlaceOfSupply string
	InterRegion   bool
	Seller        *struct {
		LegalName, TaxID, TaxIDLabel, Region, Address, FoodLicence string
	}
	Lines []struct {
		ID            string
		ProductID     string
		Quantity      float64
		UnitPrice     int64
		Gross         int64
		Discount      int64
		BillDiscount  int64
		PromoDiscount int64
		Promotions    []struct{ ID, Name string }
		TaxCode       string
		TaxRateName   string
		Taxable, Tax  int64
		Total         int64
		Components    []taxAmt
		Pack          *struct {
			Label string
			Size  float64
			Count float64
			Price int64
		}
		RefundedQuantity float64
	}
	Subtotal, PromoDiscount, BillDiscount, Discount, Tax, RoundOff, Total, Paid, Change, Refunded, PointsEarned int64
	TaxSummary                                                                                                  []taxAmt
	Payments                                                                                                    []struct {
		Method      string
		Amount      int64
		VoucherCode string
	}
	ApprovedBy    *string
	NeedsApproval bool
	Refunds       []retailRefund
	EInvoice      *struct{ Status, IRN string }
}

type retailRefund struct {
	ID, CreditNoteNo, Method, VoucherCode    string
	Amount, Tax, Taxable, RoundOff, Credited int64
}

// gstShop: an Indian business (prices include tax) registered in Kerala ("32"), rounding bills to the rupee, with
// an owner, a manager (PIN 4321) and a cashier. It returns the GST 18% and 5% rate IDs.
func (e *env) gstShop() (bid, sid string, owner, manager, cashier user, gst18, gst5 string) {
	owner, manager, cashier = newUser("owner"), newUser("manager"), newUser("cashier")
	var b struct{ ID string }
	e.must(201, owner, "POST", "/businesses", map[string]any{"name": "Kochi Mart", "storeName": "Main", "country": "IN",
		"currency": "INR", "timezone": "Asia/Kolkata"}, &b)
	bid = b.ID
	e.must(200, owner, "PUT", "/businesses/"+bid, map[string]any{"name": "Kochi Mart", "pricesIncludeTax": true, "country": "IN",
		"taxIdLabel": "GSTIN", "legalName": "Kochi Mart LLP", "taxId": "32ABCDE1234F1Z5", "address": "MG Road, Kochi",
		"foodLicence": "11223344556677", "roundTo": 100}, nil)
	var stores []storeResp
	e.must(200, owner, "GET", "/businesses/"+bid+"/stores", nil, &stores)
	sid = stores[0].ID
	for _, u := range []user{manager, cashier} {
		e.must(200, u, "GET", "/me", nil, nil)
	}
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": manager.email, "role": "manager"}, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	e.must(204, manager, "PUT", "/businesses/"+bid+"/pin", map[string]any{"pin": "4321"}, nil)
	var rates []rateResp
	e.must(200, owner, "GET", "/businesses/"+bid+"/tax-rates", nil, &rates)
	for _, r := range rates {
		switch r.Name {
		case "GST 18%":
			gst18 = r.ID
		case "GST 5%":
			gst5 = r.ID
		}
	}
	return
}

func cashSale(lines []map[string]any, amount int64) map[string]any {
	return map[string]any{"id": uuid.NewString(), "lines": lines, "payments": []map[string]any{{"method": "cash", "amount": amount}}}
}

func TestRetailTaxInvoice(t *testing.T) {
	e := setup(t)
	bid, sid, owner, _, cashier, gst18, gst5 := e.gstShop()
	var er errResp
	if got := e.do(owner, "POST", "/businesses/"+bid+"/retail/products", map[string]any{"name": "x", "price": 1, "taxRateId": uuid.NewString()}, &er); got != 422 || er.Field != "taxRateId" {
		t.Fatalf("unknown tax rate: %d %+v", got, er)
	}
	shirt := e.product(owner, bid, map[string]any{"name": "Shirt", "price": 11800, "taxRateId": gst18, "taxCode": "6205"})
	tea := e.product(owner, bid, map[string]any{"name": "Tea", "price": 4550, "taxRateId": gst5, "taxCode": "0902"})
	legacy := e.product(owner, bid, map[string]any{"name": "Old soap", "price": 1000, "taxRateBps": 1200})

	// Walk-in, same state: CGST + SGST; a bill discount spread before tax; rounded to the rupee.
	var s retailSale
	sale := cashSale([]map[string]any{{"productId": shirt.ID, "quantity": 2}, {"productId": tea.ID, "quantity": 1}}, 30000)
	sale["billDiscount"] = map[string]any{"amount": 2000}
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", sale, &s)
	l0, l1 := s.Lines[0], s.Lines[1]
	if s.Subtotal != 28150 || s.BillDiscount != 2000 || l0.BillDiscount != 1677 || l1.BillDiscount != 323 || l0.TaxCode != "6205" {
		t.Fatalf("discount spread: %+v", s)
	}
	if l0.Total != 21923 || l0.Tax != 3344 || l0.Taxable != 21923-3344 || len(l0.Components) != 2 || l0.Components[0].Name != "CGST" ||
		l0.Components[0].Amount+l0.Components[1].Amount != 3344 || l1.Tax != 201 {
		t.Fatalf("line tax: %+v / %+v", l0, l1)
	}
	if s.RoundOff != 50 || s.Total != 26200 || s.Change != 3800 || s.InterRegion || s.PlaceOfSupply != "32" {
		t.Fatalf("totals: %+v", s)
	}
	if s.Seller == nil || s.Seller.LegalName != "Kochi Mart LLP" || s.Seller.TaxID != "32ABCDE1234F1Z5" || s.Seller.TaxIDLabel != "GSTIN" ||
		s.Seller.FoodLicence != "11223344556677" {
		t.Fatalf("seller: %+v", s.Seller)
	}
	if len(s.TaxSummary) != 4 { // CGST 9%, SGST 9%, CGST 2.5%, SGST 2.5%
		t.Fatalf("summary: %+v", s.TaxSummary)
	}

	// Changing the rate later never changes the stored invoice.
	e.must(200, owner, "PUT", "/businesses/"+bid+"/tax-rates/"+gst18, map[string]any{"name": "GST 18%",
		"components": []map[string]any{{"name": "CGST", "rateBps": 1000}, {"name": "SGST", "rateBps": 1000}}}, nil)
	var again retailSale
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/sales/"+s.ID, nil, &again)
	if again.Lines[0].Tax != 3344 || again.Lines[0].Components[0].RateBps != 900 {
		t.Fatalf("stored invoice changed: %+v", again.Lines[0])
	}

	// A business customer in Karnataka ("29"): IGST, their GSTIN and place of supply on the invoice.
	var cu customerResp
	e.must(201, owner, "POST", "/businesses/"+bid+"/customers", map[string]any{"name": "Blue Hotels", "taxId": "29AAACB1234C1Z2",
		"region": "29", "creditLimit": 100000}, &cu)
	var b2b retailSale
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", map[string]any{"id": uuid.NewString(), "customerId": cu.ID,
		"lines": []map[string]any{{"productId": tea.ID, "quantity": 2}}, "payments": []map[string]any{{"method": "card", "amount": 9100}}}, &b2b)
	if !b2b.InterRegion || b2b.PlaceOfSupply != "29" || b2b.CustomerTaxID != "29AAACB1234C1Z2" || b2b.CustomerName != "Blue Hotels" ||
		len(b2b.Lines[0].Components) != 1 || b2b.Lines[0].Components[0].Name != "IGST" || b2b.Lines[0].Components[0].RateBps != 500 {
		t.Fatalf("b2b: %+v", b2b)
	}
	// Legacy single rates keep working.
	var ls retailSale
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": legacy.ID, "quantity": 1}}, 1000), &ls)
	if ls.Lines[0].Tax != 107 || ls.Lines[0].TaxRateName != "Tax" || ls.Total != 1000 {
		t.Fatalf("legacy: %+v", ls.Lines[0])
	}

	// Quote: the server's price without selling.
	var q retailSale
	e.must(200, cashier, "POST", "/stores/"+sid+"/retail/sales/quote", map[string]any{"lines": []map[string]any{{"productId": shirt.ID, "quantity": 1}},
		"billDiscount": map[string]any{"percentBps": 2000}}, &q)
	if q.Status != "quote" || q.BillDiscount != 2360 || !q.NeedsApproval {
		t.Fatalf("quote: %+v", q)
	}

	// The core reports see the invoices (retail documents) with tax by component.
	day := time.Now().In(time.FixedZone("IST", 19800)).Format("2006-01-02")
	var rep struct {
		Invoices int
		Gross    int64
		RoundOff int64
		ByModule []struct{ Key string }
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/reports/sales?from="+day+"&to="+day, nil, &rep)
	if rep.Invoices != 3 || rep.Gross != 26200+9100+1000 || rep.RoundOff != 50 || rep.ByModule[0].Key != "retail" {
		t.Fatalf("report: %+v", rep)
	}
	var g1 struct {
		B2B []struct{ Ctin string }
		HSN struct {
			Data []struct {
				HsnSc string `json:"hsn_sc"`
			}
		}
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/reports/gstr1?from="+day+"&to="+day, nil, &g1)
	if len(g1.B2B) != 1 || g1.B2B[0].Ctin != "29AAACB1234C1Z2" || len(g1.HSN.Data) < 2 {
		t.Fatalf("gstr1: %+v", g1)
	}
}

func TestRetailCustomersApprovalsAndShifts(t *testing.T) {
	e := setup(t)
	bid, sid, owner, manager, cashier, gst18, _ := e.gstShop()
	shirt := e.product(owner, bid, map[string]any{"name": "Shirt", "price": 10000, "taxRateId": gst18})
	var cu customerResp
	e.must(201, owner, "POST", "/businesses/"+bid+"/customers", map[string]any{"name": "Neighbour", "creditLimit": 25000}, &cu)

	// On account: charged to the customer, within the credit limit.
	var er errResp
	onAccount := func(qty float64, amount int64) map[string]any {
		return map[string]any{"id": uuid.NewString(), "customerId": cu.ID, "lines": []map[string]any{{"productId": shirt.ID, "quantity": qty}},
			"payments": []map[string]any{{"method": "account", "amount": amount}}}
	}
	walkIn := onAccount(1, 10000)
	delete(walkIn, "customerId")
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales", walkIn, &er); got != 422 || er.Field != "payments[0].method" {
		t.Fatalf("account without customer: %d %+v", got, er)
	}
	var s retailSale
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", onAccount(2, 20000), &s)
	e.must(200, owner, "GET", "/businesses/"+bid+"/customers/"+cu.ID, nil, &cu)
	if cu.Balance != 20000 {
		t.Fatalf("balance after account sale = %d", cu.Balance)
	}
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales", onAccount(1, 10000), &er); got != 409 || er.Field != "customerId" {
		t.Fatalf("over the credit limit: %d %+v", got, er)
	}

	// Refunds: a cashier needs a manager's PIN; refunding to the account takes it off what they owe.
	refund := map[string]any{"id": uuid.NewString(), "method": "account", "lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}}
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales/"+s.ID+"/refunds", refund, nil); got != 403 {
		t.Fatalf("cashier refund without PIN: %d", got)
	}
	refund["approvalPin"] = "9999"
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales/"+s.ID+"/refunds", refund, &er); got != 409 || er.Field != "approvalPin" {
		t.Fatalf("wrong PIN: %d %+v", got, er)
	}
	refund["approvalPin"] = "4321"
	var r retailRefund
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales/"+s.ID+"/refunds", refund, &r)
	if r.CreditNoteNo != "MAIN-R000001" || r.Amount != 10000 || r.Method != "account" {
		t.Fatalf("refund = %+v", r)
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/customers/"+cu.ID, nil, &cu)
	if cu.Balance != 10000 {
		t.Fatalf("balance after refund = %d", cu.Balance)
	}
	if got := e.do(owner, "POST", "/stores/"+sid+"/retail/sales/"+s.ID+"/refunds", map[string]any{"id": uuid.NewString(), "method": "account",
		"lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}}, nil); got != 201 {
		t.Fatalf("second refund: %d", got)
	}

	// Discounts above 10% of the bill need a manager: the cashier's sale is refused, then goes through with a PIN.
	big := cashSale([]map[string]any{{"productId": shirt.ID, "quantity": 1, "discount": 1500}}, 8500)
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales", big, &er); got != 409 || er.Field != "approvalPin" {
		t.Fatalf("big discount without PIN: %d %+v", got, er)
	}
	big["approvalPin"] = "4321"
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", big, &s)
	if s.ApprovedBy == nil || *s.ApprovedBy != manager.id || s.Discount != 1500 {
		t.Fatalf("approved sale: %+v", s)
	}
	// Managers approve their own; small discounts need nobody.
	e.must(201, manager, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": shirt.ID, "quantity": 1, "discount": 1500}}, 8500), nil)
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": shirt.ID, "quantity": 1, "discount": 500}}, 9500), nil)
	var audit []struct {
		Action string
		Amount int64
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/audit?action=retail.", nil, &audit)
	actions := map[string]int{}
	for _, a := range audit {
		actions[a.Action]++
	}
	if actions["retail.refund"] != 2 || actions["retail.discount"] != 2 {
		t.Fatalf("audit = %+v", audit)
	}
	// The threshold is a retail setting.
	e.must(200, owner, "PUT", "/businesses/"+bid+"/retail/settings", map[string]any{"discountApprovalBps": 10000}, nil)
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": shirt.ID, "quantity": 1, "discount": 5000}}, 5000), nil)

	// A store that requires shifts refuses payments without one; with a shift open, they land in it.
	e.must(200, owner, "PUT", "/stores/"+sid, map[string]any{"name": "Main", "code": "MAIN", "timezone": "Asia/Kolkata", "requireShift": true}, nil)
	sale := cashSale([]map[string]any{{"productId": shirt.ID, "quantity": 1}}, 20000)
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales", sale, &er); got != 409 || er.Field != "shift" {
		t.Fatalf("no shift: %d %+v", got, er)
	}
	var sh struct{ ID string }
	e.must(201, cashier, "POST", "/stores/"+sid+"/shifts", map[string]any{"openingFloat": 5000}, &sh)
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", sale, &s)
	refund = map[string]any{"id": uuid.NewString(), "method": "cash", "approvalPin": "4321", "lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}}
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales/"+s.ID+"/refunds", refund, nil)
	var x struct{ Sales, Refunds, CashExpected int64 }
	e.must(200, cashier, "GET", "/stores/"+sid+"/shifts/"+sh.ID, nil, &x)
	if x.Sales != 10000 || x.Refunds != -10000 || x.CashExpected != 5000 {
		t.Fatalf("shift = %+v", x)
	}
	// The last refund of a sale gives its round-off back (a sale of 0.5 units rounds up to the rupee).
	e.must(200, owner, "PUT", "/stores/"+sid, map[string]any{"name": "Main", "code": "MAIN", "timezone": "Asia/Kolkata"}, nil)
	tea := e.product(owner, bid, map[string]any{"name": "Tea dust", "price": 4550})
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": tea.ID, "quantity": 1}}, 5000), &s)
	if s.RoundOff != 50 || s.Total != 4600 {
		t.Fatalf("rounded sale: %+v", s)
	}
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/sales/"+s.ID+"/refunds", map[string]any{"id": uuid.NewString(), "method": "cash",
		"lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}}, &r)
	if r.Amount != 4600 || r.RoundOff != 50 {
		t.Fatalf("last refund = %+v", r)
	}
}
