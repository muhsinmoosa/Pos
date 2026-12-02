package apitest

import (
	"testing"
)

// The shared commerce pieces: tax setup, customers and credit, shifts, PIN approvals, audit.

type rateResp struct {
	ID         string
	Name       string
	Components []struct {
		Name    string
		RateBps int
	}
	InterComponents []struct {
		Name    string
		RateBps int
	}
}

func TestTaxSetup(t *testing.T) {
	e := setup(t)
	owner, stranger := newUser("owner"), newUser("stranger")
	var b struct {
		ID               string
		Country          string
		TaxIDLabel       string
		PricesIncludeTax bool
	}
	e.must(201, owner, "POST", "/businesses", map[string]any{"name": "Kochi Mart", "storeName": "Main", "country": "in",
		"currency": "INR", "timezone": "Asia/Kolkata"}, &b)
	if b.Country != "IN" || b.TaxIDLabel != "GSTIN" || !b.PricesIncludeTax {
		t.Fatalf("business = %+v", b)
	}
	var rates []rateResp
	e.must(200, owner, "GET", "/businesses/"+b.ID+"/tax-rates", nil, &rates)
	if len(rates) != 4 || rates[2].Name != "GST 18%" || rates[2].Components[0].Name != "CGST" || rates[2].Components[0].RateBps != 900 ||
		rates[2].InterComponents[0].RateBps != 1800 {
		t.Fatalf("rates = %+v", rates)
	}
	if got := e.do(stranger, "GET", "/businesses/"+b.ID+"/tax-rates", nil, nil); got != 404 {
		t.Fatalf("stranger: %d", got)
	}
	// Legal details: a GSTIN is checked and gives the state.
	details := map[string]any{"name": "Kochi Mart", "pricesIncludeTax": true, "country": "IN", "taxIdLabel": "GSTIN",
		"legalName": "Kochi Mart LLP", "taxId": "32abcde1234f1z5", "foodLicence": "11223344556677", "roundTo": 100}
	var upd struct {
		TaxID   string
		Region  string
		RoundTo int
	}
	e.must(200, owner, "PUT", "/businesses/"+b.ID, details, &upd)
	if upd.TaxID != "32ABCDE1234F1Z5" || upd.Region != "32" || upd.RoundTo != 100 {
		t.Fatalf("details = %+v", upd)
	}
	details["taxId"] = "BAD"
	var er errResp
	if got := e.do(owner, "PUT", "/businesses/"+b.ID, details, &er); got != 422 || er.Field != "taxId" {
		t.Fatalf("bad GSTIN: %d %+v", got, er)
	}
	// A custom rate with cess, and an archived one.
	var cess rateResp
	e.must(201, owner, "POST", "/businesses/"+b.ID+"/tax-rates", map[string]any{"name": "GST 40% + cess",
		"components":      []map[string]any{{"name": "CGST", "rateBps": 2000}, {"name": "SGST", "rateBps": 2000}, {"name": "Cess", "rateBps": 1200}},
		"interComponents": []map[string]any{{"name": "IGST", "rateBps": 4000}, {"name": "Cess", "rateBps": 1200}}}, &cess)
	if len(cess.Components) != 3 {
		t.Fatalf("cess = %+v", cess)
	}
	if got := e.do(owner, "POST", "/businesses/"+b.ID+"/tax-rates", map[string]any{"name": "x", "components": []any{}}, &er); got != 422 {
		t.Fatalf("empty rate: %d", got)
	}
	// A UK shop: VAT presets, prices with VAT.
	var uk struct{ ID, TaxIDLabel string }
	e.must(201, owner, "POST", "/businesses", map[string]any{"name": "Corner Shop", "country": "GB", "currency": "GBP"}, &uk)
	e.must(200, owner, "GET", "/businesses/"+uk.ID+"/tax-rates", nil, &rates)
	if uk.TaxIDLabel != "VAT No" || len(rates) != 3 || rates[2].Name != "VAT 20%" {
		t.Fatalf("uk = %+v %+v", uk, rates)
	}
	// Applying a preset twice doesn't duplicate.
	e.must(200, owner, "POST", "/businesses/"+uk.ID+"/tax-rates/preset", map[string]any{"country": "GB"}, &rates)
	if len(rates) != 3 {
		t.Fatalf("preset twice: %d", len(rates))
	}
	var presets []struct{ Country string }
	e.must(200, user{}, "GET", "/public/tax-presets", nil, &presets)
	if len(presets) < 5 || presets[0].Country != "IN" {
		t.Fatalf("presets = %+v", presets)
	}
}

type customerResp struct {
	ID          string
	Name        string
	Phone       string
	Region      string
	CreditLimit int64
	Balance     int64
}

func TestCustomersAndCredit(t *testing.T) {
	e := setup(t)
	owner, cashier := newUser("owner"), newUser("cashier")
	bid, sid := e.newBusiness(owner, true)
	e.must(200, cashier, "GET", "/me", nil, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	base := "/businesses/" + bid + "/customers"

	// Staff add customers at the till but can't give credit.
	var walkin customerResp
	e.must(201, cashier, "POST", base, map[string]any{"name": "Asha", "phone": "+91 98470 12345"}, &walkin)
	if walkin.Phone != "+919847012345" {
		t.Fatalf("phone = %q", walkin.Phone)
	}
	if got := e.do(cashier, "POST", base, map[string]any{"name": "Ravi", "creditLimit": 500000}, nil); got != 403 {
		t.Fatalf("cashier gives credit: %d", got)
	}
	var er errResp
	if got := e.do(cashier, "POST", base, map[string]any{"name": "Asha 2", "phone": "+919847012345"}, &er); got != 409 || er.Field != "phone" {
		t.Fatalf("duplicate phone: %d %+v", got, er)
	}
	var trader customerResp
	e.must(201, owner, "POST", base, map[string]any{"name": "Ravi Traders", "taxId": "29ABCDE1234F1Z5", "creditLimit": 500000}, &trader)
	if trader.Region != "29" {
		t.Fatalf("region from GSTIN = %q", trader.Region)
	}
	var list struct {
		Items []customerResp
		Total int
	}
	e.must(200, cashier, "GET", base+"?q=9847", nil, &list)
	if list.Total != 1 || list.Items[0].ID != walkin.ID {
		t.Fatalf("search = %+v", list)
	}

	// Opening balance by the owner (audited), then dues paid at the till.
	if got := e.do(cashier, "POST", base+"/"+trader.ID+"/adjustments", map[string]any{"amount": 120000, "note": "opening"}, nil); got != 403 {
		t.Fatalf("cashier adjusts: %d", got)
	}
	e.must(201, owner, "POST", base+"/"+trader.ID+"/adjustments", map[string]any{"amount": 120000, "note": "Opening balance"}, &trader)
	e.must(201, cashier, "POST", base+"/"+trader.ID+"/payments", map[string]any{"storeId": sid, "amount": 20000, "method": "upi"}, &trader)
	if trader.Balance != 100000 {
		t.Fatalf("balance = %d", trader.Balance)
	}
	e.must(200, cashier, "GET", base+"?due=true", nil, &list)
	if list.Total != 1 || list.Items[0].ID != trader.ID {
		t.Fatalf("due list = %+v", list)
	}
	var ledger []struct {
		Kind    string
		Amount  int64
		Balance int64
		Method  string
	}
	e.must(200, owner, "GET", base+"/"+trader.ID+"/ledger", nil, &ledger)
	if len(ledger) != 2 || ledger[0].Kind != "payment" || ledger[0].Amount != -20000 || ledger[0].Balance != 100000 || ledger[1].Kind != "adjustment" {
		t.Fatalf("ledger = %+v", ledger)
	}
	var audit []struct {
		Action string
		Amount int64
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/audit", nil, &audit)
	if len(audit) != 1 || audit[0].Action != "customer.adjust_balance" || audit[0].Amount != 120000 {
		t.Fatalf("audit = %+v", audit)
	}
	if got := e.do(cashier, "GET", "/businesses/"+bid+"/audit", nil, nil); got != 403 {
		t.Fatalf("cashier reads audit: %d", got)
	}
}

type shiftReport struct {
	ID           string
	OpeningFloat int64
	Dues         int64
	PayIns       int64
	PayOuts      int64
	CashExpected int64
	Difference   *int64
	ByMethod     []struct {
		Method string
		Amount int64
	}
}

func TestShiftsAndApprovals(t *testing.T) {
	e := setup(t)
	owner, manager, cashier := newUser("owner"), newUser("manager"), newUser("cashier")
	bid, sid := e.newBusiness(owner, true)
	for _, u := range []user{manager, cashier} {
		e.must(200, u, "GET", "/me", nil, nil)
	}
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": manager.email, "role": "manager"}, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	shifts := "/stores/" + sid + "/shifts"

	var cur *shiftReport
	e.must(200, cashier, "GET", shifts+"/current", nil, &cur)
	if cur != nil {
		t.Fatalf("no shift yet: %+v", cur)
	}
	var sh shiftReport
	e.must(201, cashier, "POST", shifts, map[string]any{"register": "Till 1", "openingFloat": 200000}, &sh)
	if got := e.do(cashier, "POST", shifts, map[string]any{}, nil); got != 409 {
		t.Fatalf("second shift: %d", got)
	}
	// Customer dues paid in cash land in the shift.
	var cu customerResp
	e.must(201, owner, "POST", "/businesses/"+bid+"/customers", map[string]any{"name": "Neighbour", "creditLimit": 100000}, &cu)
	e.must(201, owner, "POST", "/businesses/"+bid+"/customers/"+cu.ID+"/adjustments", map[string]any{"amount": 50000, "note": "old dues"}, nil)
	e.must(201, cashier, "POST", "/businesses/"+bid+"/customers/"+cu.ID+"/payments", map[string]any{"storeId": sid, "amount": 30000, "method": "cash"}, nil)

	// Pay-in is fine; pay-out needs a manager's PIN.
	e.must(200, cashier, "POST", shifts+"/"+sh.ID+"/cash", map[string]any{"kind": "pay_in", "amount": 10000, "note": "Change from bank"}, nil)
	if got := e.do(cashier, "POST", shifts+"/"+sh.ID+"/cash", map[string]any{"kind": "pay_out", "amount": 5000, "note": "Milk"}, nil); got != 403 {
		t.Fatalf("pay-out without PIN: %d", got)
	}
	e.must(204, manager, "PUT", "/businesses/"+bid+"/pin", map[string]any{"pin": "4321"}, nil)
	if got := e.do(cashier, "PUT", "/businesses/"+bid+"/pin", map[string]any{"pin": "4321"}, nil); got != 409 {
		t.Fatalf("same PIN twice: %d", got)
	}
	e.must(204, cashier, "PUT", "/businesses/"+bid+"/pin", map[string]any{"pin": "1111"}, nil)
	var er errResp
	if got := e.do(cashier, "POST", shifts+"/"+sh.ID+"/cash", map[string]any{"kind": "pay_out", "amount": 5000, "note": "Milk",
		"approvalPin": "1111"}, &er); got != 409 || er.Field != "approvalPin" {
		t.Fatalf("own (cashier) PIN: %d %+v", got, er)
	}
	e.must(200, cashier, "POST", shifts+"/"+sh.ID+"/cash", map[string]any{"kind": "pay_out", "amount": 5000, "note": "Milk",
		"approvalPin": "4321"}, &sh)
	if sh.Dues != 30000 || sh.PayIns != 10000 || sh.PayOuts != -5000 || sh.CashExpected != 235000 {
		t.Fatalf("X report = %+v", sh)
	}
	// The cashier counts ₹10 short; the manager sees every shift, the cashier only theirs.
	var z shiftReport
	e.must(200, cashier, "POST", shifts+"/"+sh.ID+"/close", map[string]any{"countedCash": 234000, "note": "short"}, &z)
	if z.Difference == nil || *z.Difference != -1000 {
		t.Fatalf("Z report = %+v", z)
	}
	if got := e.do(cashier, "POST", shifts+"/"+sh.ID+"/close", map[string]any{"countedCash": 1}, nil); got != 409 {
		t.Fatalf("close twice: %d", got)
	}
	var mine []struct{ ID string }
	e.must(200, manager, "GET", shifts, nil, &mine)
	if len(mine) != 1 {
		t.Fatalf("manager shifts = %+v", mine)
	}
	e.must(201, manager, "POST", shifts, map[string]any{}, nil)
	e.must(200, cashier, "GET", shifts, nil, &mine)
	if len(mine) != 1 {
		t.Fatalf("cashier sees others' shifts: %+v", mine)
	}
	var audit []struct {
		Action       string
		ApproverName string
		Amount       int64
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/audit?action=shift.", nil, &audit)
	if len(audit) != 2 || audit[0].Action != "shift.cash_difference" || audit[0].Amount != -1000 ||
		audit[1].Action != "shift.pay_out" || audit[1].ApproverName != "manager" {
		t.Fatalf("audit = %+v", audit)
	}
	// A store that requires shifts refuses dues from someone without one.
	e.must(200, owner, "PUT", "/stores/"+sid, map[string]any{"name": "Main", "code": "MAIN", "timezone": "Asia/Kolkata", "requireShift": true}, nil)
	if got := e.do(cashier, "POST", "/businesses/"+bid+"/customers/"+cu.ID+"/payments", map[string]any{"storeId": sid, "amount": 100, "method": "cash"}, &er); got != 409 || er.Field != "shift" {
		t.Fatalf("no shift: %d %+v", got, er)
	}
}

func TestReportsEmpty(t *testing.T) {
	e := setup(t)
	owner, cashier := newUser("owner"), newUser("cashier")
	bid, sid := e.newBusiness(owner, true)
	e.must(200, cashier, "GET", "/me", nil, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	var rep struct {
		Invoices int
		Currency string
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/reports/sales?from=2026-01-01&to=2026-01-31", nil, &rep)
	if rep.Invoices != 0 || rep.Currency != "INR" {
		t.Fatalf("report = %+v", rep)
	}
	if got := e.do(cashier, "GET", "/businesses/"+bid+"/reports/sales", nil, nil); got != 403 {
		t.Fatalf("cashier business report: %d", got)
	}
	if got := e.do(cashier, "GET", "/businesses/"+bid+"/reports/sales?storeId="+sid, nil, nil); got != 403 {
		t.Fatalf("cashier store report: %d", got)
	}
	var er errResp
	if got := e.do(owner, "GET", "/businesses/"+bid+"/reports/gstr1?from=2026-01-01&to=2026-01-31", nil, &er); got != 422 || er.Field != "taxId" {
		t.Fatalf("gstr1 without GSTIN: %d %+v", got, er)
	}
	if got := e.do(owner, "GET", "/businesses/"+bid+"/reports/sales?from=2026-02-01&to=2026-01-01", nil, nil); got != 422 {
		t.Fatalf("backwards range: %d", got)
	}
}

func TestSuppliers(t *testing.T) {
	e := setup(t)
	owner, manager, cashier := newUser("owner"), newUser("manager"), newUser("cashier")
	bid, sid := e.newBusiness(owner, true)
	for _, u := range []user{manager, cashier} {
		e.must(200, u, "GET", "/me", nil, nil)
	}
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": manager.email, "role": "manager"}, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	base := "/businesses/" + bid + "/suppliers"
	if got := e.do(cashier, "GET", base, nil, nil); got != 403 {
		t.Fatalf("cashier lists suppliers: %d", got)
	}
	var su struct {
		ID      string
		Balance int64
	}
	e.must(201, manager, "POST", base, map[string]any{"name": "Fresh Farms", "phone": "0484 222 333"}, &su)
	// A manager pays cash from their shift; the owner pays by bank.
	var sh struct{ ID string }
	e.must(201, manager, "POST", "/stores/"+sid+"/shifts", map[string]any{"openingFloat": 100000}, &sh)
	e.must(201, manager, "POST", base+"/"+su.ID+"/payments", map[string]any{"storeId": sid, "amount": 30000, "method": "cash", "refNo": "B-12"}, &su)
	e.must(201, owner, "POST", base+"/"+su.ID+"/payments", map[string]any{"amount": 20000, "method": "bank"}, &su)
	if su.Balance != -50000 {
		t.Fatalf("balance = %d", su.Balance)
	}
	if got := e.do(manager, "POST", base+"/"+su.ID+"/payments", map[string]any{"amount": 1, "method": "bank"}, nil); got != 403 {
		t.Fatalf("manager pays without a store: %d", got)
	}
	var x shiftReport
	e.must(200, manager, "GET", "/stores/"+sid+"/shifts/"+sh.ID, nil, &x)
	if x.PayOuts != -30000 || x.CashExpected != 70000 {
		t.Fatalf("shift = %+v", x)
	}
	var ledger []struct{ Kind string }
	e.must(200, owner, "GET", base+"/"+su.ID+"/ledger", nil, &ledger)
	if len(ledger) != 2 {
		t.Fatalf("ledger = %+v", ledger)
	}
	if got := e.do(manager, "PUT", base+"/"+su.ID, map[string]any{"name": "x"}, nil); got != 403 {
		t.Fatalf("manager edits supplier: %d", got)
	}
}
