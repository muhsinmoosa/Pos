package apitest

import (
	"testing"
)

// Restaurant billing with the core: tax rates with components, place of supply, service and packaging charges,
// round-off, invoice numbers, approvals and audit, shifts, customers on account, tips, the core reports.

type rBill struct {
	rOrder
	InvoiceNo        string
	RoundOff         int64
	ChargesTotal     int64
	ServiceChargeBps int
	Tips             int64
	InterRegion      bool
	PlaceOfSupply    string
	CustomerID       *string
	Customer         struct{ Name, TaxID string }
	Payments         []struct{ Method string }
	Charges          []struct {
		Kind         string
		Taxable, Tax int64
		Total        int64
	}
	TaxSummary []struct {
		Name    string
		RateBps int
		Amount  int64
	}
	Lines []struct {
		ID            string
		Taxable, Tax  int64
		Total         int64
		TaxCode       string
		TaxComponents []struct {
			Name   string
			Amount int64
		}
	}
}

type indiaRestaurant struct {
	bid, sid, t1, paneer, gst5, gst18 string
	owner, waiter, biller, manager    user
}

// newIndiaRestaurant: a GST-registered restaurant in Kerala (state 32) rounding bills to the rupee, with a 5% GST
// dish that has a packaging charge.
func (e *env) newIndiaRestaurant() indiaRestaurant {
	e.t.Helper()
	f := indiaRestaurant{owner: newUser("owner"), waiter: newUser("waiter"), biller: newUser("biller"), manager: newUser("manager")}
	var b bizResp
	e.must(201, f.owner, "POST", "/businesses", map[string]any{"name": "Paragon", "storeName": "MG Road", "country": "IN",
		"currency": "INR", "timezone": "Asia/Kolkata", "modules": []string{"restaurant"}}, &b)
	f.bid = b.ID
	e.must(200, f.owner, "PUT", "/businesses/"+f.bid, map[string]any{"name": "Paragon", "pricesIncludeTax": true, "country": "IN",
		"taxIdLabel": "GSTIN", "legalName": "Paragon Hotels LLP", "taxId": "32ABCDE1234F1Z5", "foodLicence": "11223344556677", "roundTo": 100}, nil)
	var stores []storeResp
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/stores", nil, &stores)
	f.sid = stores[0].ID
	var rates []rateResp
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/tax-rates", nil, &rates)
	f.gst5, f.gst18 = rates[1].ID, rates[2].ID
	var it struct{ ID string }
	e.must(201, f.owner, "POST", "/businesses/"+f.bid+"/restaurant/items", map[string]any{"name": "Paneer tikka", "price": 20950,
		"taxRateId": f.gst5, "taxCode": "996331", "packagingCharge": 1000}, &it)
	f.paneer = it.ID
	var t struct{ ID string }
	e.must(201, f.owner, "POST", "/stores/"+f.sid+"/restaurant/tables", map[string]any{"name": "T1"}, &t)
	f.t1 = t.ID
	for role, u := range map[string]user{"waiter": f.waiter, "biller": f.biller, "manager": f.manager} {
		e.must(200, u, "GET", "/me", nil, nil)
		e.must(201, f.owner, "POST", "/stores/"+f.sid+"/members", map[string]any{"email": u.email, "role": role}, nil)
	}
	return f
}

func TestRestaurantTaxAndBilling(t *testing.T) {
	e := setup(t)
	f := e.newIndiaRestaurant()
	S := "/stores/" + f.sid + "/restaurant"
	var er errResp

	if got := e.do(f.owner, "POST", "/businesses/"+f.bid+"/restaurant/items", map[string]any{"name": "X", "price": 100,
		"taxRateId": "6c1b8f7e-0000-4000-8000-000000000000"}, &er); got != 422 || er.Field != "taxRateId" {
		t.Fatalf("unknown tax rate: %d %+v", got, er)
	}
	// 10% service charge on dine-in, taxed at 5%.
	settings := map[string]any{"serviceChargeBps": 1000, "serviceChargeTypes": []string{"dine_in"}, "serviceChargeTaxRateId": f.gst5,
		"serviceChargeTaxCode": "996331", "discountApprovalBps": 1000}
	if got := e.do(f.waiter, "PUT", S+"/settings", settings, nil); got != 403 {
		t.Fatalf("waiter changes settings: %d", got)
	}
	e.must(200, f.owner, "PUT", S+"/settings", settings, nil)

	// 2 × ₹209.50 incl. 5%: tax 19.95 (CGST 9.98 + SGST 9.97). Service 10% of 399.05 = 39.91 + 5% (1.00 + 1.00).
	// 419.00 + 41.91 = 460.91, rounded to 461.00 (+0.09).
	var o rBill
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "dine_in", "tableId": f.t1,
		"lines": []map[string]any{{"itemId": f.paneer, "quantity": 2}}}, &o)
	if o.Total != 46100 || o.RoundOff != 9 || o.ChargesTotal != 4191 || o.Tax != 1995+200 || o.ServiceChargeBps != 1000 ||
		len(o.Charges) != 1 || o.Charges[0].Kind != "service" || o.Charges[0].Taxable != 3991 {
		t.Fatalf("order = %+v", o)
	}
	l := o.Lines[0]
	if l.Taxable != 39905 || l.TaxCode != "996331" || len(l.TaxComponents) != 2 || l.TaxComponents[0].Name != "CGST" ||
		l.TaxComponents[0].Amount != 998 || l.TaxComponents[1].Amount != 997 {
		t.Fatalf("line = %+v", l)
	}
	if len(o.TaxSummary) != 2 || o.TaxSummary[0].Amount != 1098 || o.TaxSummary[1].Amount != 1097 || o.PlaceOfSupply != "32" || o.InterRegion {
		t.Fatalf("tax summary = %+v %s", o.TaxSummary, o.PlaceOfSupply)
	}
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", nil, nil)
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/bill", nil, &o)
	if o.InvoiceNo != "MAIN/00001" || o.Status != "billed" {
		t.Fatalf("billed = %+v", o)
	}

	// 20% off is over the outlet's 10%: the biller needs a manager's PIN.
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/bill", map[string]any{"discountBps": 500}, nil); got != 403 {
		t.Fatalf("waiter discount: %d", got)
	}
	if got := e.do(f.biller, "POST", S+"/orders/"+o.ID+"/bill", map[string]any{"discountBps": 2000}, nil); got != 403 {
		t.Fatalf("big discount without PIN: %d", got)
	}
	e.must(204, f.manager, "PUT", "/businesses/"+f.bid+"/pin", map[string]any{"pin": "2468"}, nil)
	if got := e.do(f.biller, "POST", S+"/orders/"+o.ID+"/bill", map[string]any{"discountBps": 2000, "approvalPin": "1357"}, &er); got != 409 ||
		er.Field != "approvalPin" {
		t.Fatalf("wrong PIN: %d %+v", got, er)
	}
	e.must(200, f.biller, "POST", S+"/orders/"+o.ID+"/bill", map[string]any{"discountBps": 2000, "approvalPin": "2468"}, &o)
	// 419.00 − 83.80 = 335.20 (taxable 319.24); service 31.92 + 1.60 → 368.72 → 369.00. The invoice number stays.
	if o.Total != 36900 || o.Discount != 8380 || o.InvoiceNo != "MAIN/00001" {
		t.Fatalf("discounted = %+v", o)
	}
	// The guest declines the service charge.
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/service-charge", map[string]any{"bps": 0}, nil); got != 403 {
		t.Fatalf("waiter removes service charge: %d", got)
	}
	e.must(200, f.biller, "POST", S+"/orders/"+o.ID+"/service-charge", map[string]any{"bps": 0}, &o)
	if o.Total != 33500 || o.RoundOff != -20 || len(o.Charges) != 0 {
		t.Fatalf("no service charge = %+v", o)
	}

	// The outlet requires shifts: no payment without one. Card with a tip, then cash.
	e.must(200, f.owner, "PUT", "/stores/"+f.sid, map[string]any{"name": "MG Road", "code": "MAIN", "timezone": "Asia/Kolkata", "requireShift": true}, nil)
	if got := e.do(f.biller, "POST", S+"/orders/"+o.ID+"/payments", map[string]any{"method": "cash", "amount": 33500}, &er); got != 409 || er.Field != "shift" {
		t.Fatalf("no shift: %d %+v", got, er)
	}
	var sh shiftReport
	e.must(201, f.biller, "POST", "/stores/"+f.sid+"/shifts", map[string]any{"openingFloat": 0}, &sh)
	pay := map[string]any{"id": "0b8a4c1e-1111-4a2b-9c3d-5e6f7a8b9c0d", "method": "card", "amount": 20000, "tip": 500}
	e.must(201, f.biller, "POST", S+"/orders/"+o.ID+"/payments", pay, &o)
	e.must(201, f.biller, "POST", S+"/orders/"+o.ID+"/payments", pay, &o) // a retry: taken once
	if o.Paid != 20000 || o.Tips != 500 || len(o.Payments) != 1 {
		t.Fatalf("card + tip = %+v", o)
	}
	e.must(201, f.biller, "POST", S+"/orders/"+o.ID+"/payments", map[string]any{"method": "cash", "amount": 15000}, &o)
	if o.Status != "paid" || o.Change != 1500 {
		t.Fatalf("paid = %+v", o)
	}
	var x struct {
		Sales, PayIns int64
	}
	e.must(200, f.biller, "GET", "/stores/"+f.sid+"/shifts/current", nil, &x)
	if x.Sales != 33500 || x.PayIns != 500 {
		t.Fatalf("shift = %+v", x)
	}

	// Voiding a sent item and cancelling need a manager's PIN; both are audited.
	var v rBill
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "dine_in", "tableId": f.t1,
		"lines": []map[string]any{{"itemId": f.paneer, "quantity": 1}}}, &v)
	e.must(200, f.waiter, "POST", S+"/orders/"+v.ID+"/kot", nil, nil)
	void := S + "/orders/" + v.ID + "/lines/" + v.Lines[0].ID + "/void"
	if got := e.do(f.waiter, "POST", void, map[string]any{"reason": "dropped"}, nil); got != 403 {
		t.Fatalf("void without PIN: %d", got)
	}
	e.must(200, f.waiter, "POST", void, map[string]any{"reason": "dropped", "approvalPin": "2468"}, nil)
	if got := e.do(f.waiter, "POST", S+"/orders/"+v.ID+"/cancel", map[string]any{"reason": "left"}, nil); got != 403 {
		t.Fatalf("cancel without PIN: %d", got)
	}
	e.must(200, f.waiter, "POST", S+"/orders/"+v.ID+"/cancel", map[string]any{"reason": "left", "approvalPin": "2468"}, nil)
	var audit []struct {
		Action, ApproverName string
		Amount               int64
	}
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/audit?action=restaurant.", nil, &audit)
	if len(audit) != 4 || audit[0].Action != "restaurant.cancel" || audit[0].ApproverName != "manager" ||
		audit[1].Action != "restaurant.void_line" || audit[1].Amount != 20950 || audit[2].Action != "restaurant.service_charge" ||
		audit[3].Action != "restaurant.discount" || audit[3].Amount != 8380 {
		t.Fatalf("audit = %+v", audit)
	}

	// A company from Karnataka (29) on credit: a takeaway with packaging, taxed as IGST, put on their account.
	var cu customerResp
	e.must(201, f.owner, "POST", "/businesses/"+f.bid+"/customers", map[string]any{"name": "Infosys Mysuru", "taxId": "29AAAAA0000A1Z5",
		"region": "29", "creditLimit": 1000000}, &cu)
	var b2b rBill
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway", "customerId": cu.ID,
		"lines": []map[string]any{{"itemId": f.paneer, "quantity": 1}}}, &b2b)
	// 209.50 (IGST 9.98) + packaging 10.00 (IGST 0.48) = 219.50 → 220.00.
	if !b2b.InterRegion || b2b.PlaceOfSupply != "29" || b2b.Total != 22000 || b2b.RoundOff != 50 || len(b2b.TaxSummary) != 1 ||
		b2b.TaxSummary[0].Name != "IGST" || b2b.TaxSummary[0].Amount != 998+48 || b2b.Customer.TaxID != "29AAAAA0000A1Z5" ||
		len(b2b.Charges) != 1 || b2b.Charges[0].Kind != "packaging" {
		t.Fatalf("b2b = %+v", b2b)
	}
	e.must(200, f.waiter, "POST", S+"/orders/"+b2b.ID+"/kot", nil, nil)
	e.must(200, f.waiter, "POST", S+"/orders/"+b2b.ID+"/bill", nil, nil)
	e.must(201, f.biller, "POST", S+"/orders/"+b2b.ID+"/payments", map[string]any{"method": "account", "amount": 22000}, &b2b)
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/customers/"+cu.ID, nil, &cu)
	if b2b.Status != "paid" || cu.Balance != 22000 {
		t.Fatalf("on account: %+v balance %d", b2b.Status, cu.Balance)
	}
	var inv struct {
		Order  rBill
		Seller struct{ LegalName, TaxID, TaxIDLabel, FoodLicence, Region string }
	}
	e.must(200, f.biller, "GET", S+"/orders/"+b2b.ID+"/invoice", nil, &inv)
	if inv.Seller.TaxIDLabel != "GSTIN" || inv.Seller.TaxID != "32ABCDE1234F1Z5" || inv.Seller.FoodLicence != "11223344556677" ||
		inv.Seller.LegalName != "Paragon Hotels LLP" || inv.Order.InvoiceNo != "MAIN/00002" {
		t.Fatalf("invoice = %+v", inv)
	}
	// Account sales need a customer.
	var walk rBill
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway", "lines": []map[string]any{{"itemId": f.paneer, "quantity": 1}}}, &walk)
	e.must(200, f.waiter, "POST", S+"/orders/"+walk.ID+"/kot", nil, nil)
	e.must(200, f.waiter, "POST", S+"/orders/"+walk.ID+"/bill", nil, nil)
	if got := e.do(f.biller, "POST", S+"/orders/"+walk.ID+"/payments", map[string]any{"method": "account", "amount": 100}, &er); got != 422 ||
		er.Field != "method" {
		t.Fatalf("account without customer: %d %+v", got, er)
	}

	// The core reports read the restaurant's invoices.
	var sales struct {
		Invoices  int
		Gross     int64
		Charges   int64
		RoundOff  int64
		ByChannel []struct {
			Key   string
			Total int64
		}
		ByPayment []struct {
			Key   string
			Total int64
		}
	}
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/reports/sales", nil, &sales)
	if sales.Invoices != 2 || sales.Gross != 33500+22000 || sales.Charges != 1000 || sales.RoundOff != -20+50 || len(sales.ByChannel) != 2 {
		t.Fatalf("sales = %+v", sales)
	}
	var taxRep struct {
		Tax       int64
		ByTaxCode []struct{ Key string }
		B2B       []struct{ CustomerTaxID, No, PlaceOfSupply string }
	}
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/reports/tax", nil, &taxRep)
	if len(taxRep.B2B) != 1 || taxRep.B2B[0].CustomerTaxID != "29AAAAA0000A1Z5" || taxRep.B2B[0].No != "MAIN/00002" ||
		taxRep.B2B[0].PlaceOfSupply != "29" || len(taxRep.ByTaxCode) == 0 || taxRep.ByTaxCode[0].Key != "996331" {
		t.Fatalf("tax report = %+v", taxRep)
	}
}
