package apitest

import (
	"testing"

	"github.com/google/uuid"
)

// Retail with the core growth helpers: loyalty points, vouchers and store credit, UPI payment intents, e-invoices.

func TestRetailGrowthPayments(t *testing.T) {
	g := setupGrowth(t)
	bid, sid, owner, _, cashier := g.indianShop("IN", "32ABCDE1234F1Z5")
	rice := g.product(owner, bid, map[string]any{"name": "Rice", "unit": "kg", "price": 10000})
	var cu customerResp
	g.must(201, cashier, "POST", "/businesses/"+bid+"/customers", map[string]any{"name": "Asha", "phone": "9847012345"}, &cu)
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/loyalty",
		map[string]any{"enabled": true, "spendPerPoint": 10000, "pointValue": 100, "minRedeem": 1, "expiryDays": 30}, nil)
	sales := "/stores/" + sid + "/retail/sales"
	points := func() int64 {
		var p struct{ Points int64 }
		g.must(200, owner, "GET", "/businesses/"+bid+"/customers/"+cu.ID+"/points", nil, &p)
		return p.Points
	}

	// Points: earned on money spent; paid with; not without a customer.
	var s retailSale
	sale := cashSale([]map[string]any{{"productId": rice.ID, "quantity": 5.5}}, 55000)
	sale["customerId"] = cu.ID
	g.must(201, cashier, "POST", sales, sale, &s)
	if s.PointsEarned != 5 || points() != 5 {
		t.Fatalf("earned = %d, balance %d", s.PointsEarned, points())
	}
	withPoints := map[string]any{"id": uuid.NewString(), "customerId": cu.ID, "lines": []map[string]any{{"productId": rice.ID, "quantity": 1}},
		"payments": []map[string]any{{"method": "points", "amount": 300}, {"method": "cash", "amount": 9700}}}
	g.must(201, cashier, "POST", sales, withPoints, &s)
	if s.PointsEarned != 0 || points() != 2 {
		t.Fatalf("after paying with points: %d", points())
	}
	var er errResp
	noCustomer := cashSale([]map[string]any{{"productId": rice.ID, "quantity": 1}}, 9700)
	noCustomer["payments"] = []map[string]any{{"method": "points", "amount": 300}, {"method": "cash", "amount": 9700}}
	if got := g.do(cashier, "POST", sales, noCustomer, &er); got != 422 || er.Field != "payments[0].method" {
		t.Fatalf("points without a customer: %d %+v", got, er)
	}
	// Points go back on a refund to points; more than was paid with points is refused.
	refund := map[string]any{"id": uuid.NewString(), "method": "points", "lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}}
	if got := g.do(owner, "POST", sales+"/"+s.ID+"/refunds", refund, &er); got != 422 || er.Field != "method" {
		t.Fatalf("refunding 100.00 as points: %d %+v", got, er)
	}

	// Vouchers: pay with a gift voucher, refund onto it, or give store credit.
	var v struct {
		Code    string
		Balance int64
		Kind    string
	}
	g.must(201, cashier, "POST", "/businesses/"+bid+"/vouchers", map[string]any{"storeId": sid, "amount": 50000, "sold": true, "method": "cash"}, &v)
	paid := map[string]any{"id": uuid.NewString(), "lines": []map[string]any{{"productId": rice.ID, "quantity": 2}},
		"payments": []map[string]any{{"method": "voucher", "amount": 20000, "voucherCode": v.Code}}}
	g.must(201, cashier, "POST", sales, paid, &s)
	g.must(200, cashier, "GET", "/businesses/"+bid+"/vouchers/"+v.Code, nil, &v)
	if v.Balance != 30000 || s.Payments[0].VoucherCode != v.Code {
		t.Fatalf("voucher after sale = %+v", v)
	}
	over := map[string]any{"id": uuid.NewString(), "lines": []map[string]any{{"productId": rice.ID, "quantity": 4}},
		"payments": []map[string]any{{"method": "voucher", "amount": 40000, "voucherCode": v.Code}}}
	if got := g.do(cashier, "POST", sales, over, &er); got != 409 || er.Field != "voucherCode" {
		t.Fatalf("voucher short: %d %+v", got, er)
	}
	var r retailRefund
	g.must(201, owner, "POST", sales+"/"+s.ID+"/refunds", map[string]any{"id": uuid.NewString(), "method": "voucher",
		"lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}}, &r)
	g.must(200, cashier, "GET", "/businesses/"+bid+"/vouchers/"+v.Code, nil, &v)
	if v.Balance != 40000 || r.VoucherCode != v.Code {
		t.Fatalf("refunded to voucher: %+v %+v", v, r)
	}
	g.must(201, owner, "POST", sales+"/"+s.ID+"/refunds", map[string]any{"id": uuid.NewString(), "storeCredit": true, "storeCreditDays": 90,
		"lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}}, &r)
	if r.Method != "voucher" || r.VoucherCode == "" || r.VoucherCode == v.Code {
		t.Fatalf("store credit refund = %+v", r)
	}
	g.must(200, cashier, "GET", "/businesses/"+bid+"/vouchers/"+r.VoucherCode, nil, &v)
	if v.Kind != "store_credit" || v.Balance != 10000 {
		t.Fatalf("store credit = %+v", v)
	}

	// UPI by dynamic QR: the confirmed intent pays one sale, never two.
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/payments", map[string]any{"upiVpa": "kochimart@okaxis"}, nil)
	var p struct{ ID string }
	g.must(201, cashier, "POST", "/stores/"+sid+"/payments", map[string]any{"method": "upi", "amount": 10000, "refModule": "retail"}, &p)
	upi := map[string]any{"id": uuid.NewString(), "lines": []map[string]any{{"productId": rice.ID, "quantity": 1}},
		"payments": []map[string]any{{"method": "upi", "amount": 10000, "intentId": p.ID}}}
	if got := g.do(cashier, "POST", sales, upi, &er); got != 409 {
		t.Fatalf("unpaid intent: %d %+v", got, er)
	}
	g.must(200, cashier, "POST", "/stores/"+sid+"/payments/"+p.ID+"/confirm", nil, nil)
	g.must(201, cashier, "POST", sales, upi, &s)
	upi["id"] = uuid.NewString()
	if got := g.do(cashier, "POST", sales, upi, &er); got != 409 {
		t.Fatalf("intent used twice: %d %+v", got, er)
	}

	// E-invoices: a B2B sale gets an IRN after it is committed; the credit note too.
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/einvoice", map[string]any{"enabled": true, "provider": "sandbox"}, nil)
	var hotel customerResp
	g.must(201, owner, "POST", "/businesses/"+bid+"/customers", map[string]any{"name": "Blue Hotels", "taxId": "32AAACB1234C1Z2"}, &hotel)
	b2b := cashSale([]map[string]any{{"productId": rice.ID, "quantity": 3}}, 30000)
	b2b["customerId"] = hotel.ID
	g.must(201, cashier, "POST", sales, b2b, &s)
	if s.EInvoice == nil || s.EInvoice.Status != "generated" || len(s.EInvoice.IRN) != 64 {
		t.Fatalf("e-invoice = %+v", s.EInvoice)
	}
	g.must(201, owner, "POST", sales+"/"+s.ID+"/refunds", map[string]any{"id": uuid.NewString(), "method": "cash",
		"lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}}, &r)
	var einvoices []struct{ DocumentNo string }
	g.must(200, owner, "GET", "/businesses/"+bid+"/einvoices", nil, &einvoices)
	if len(einvoices) != 2 {
		t.Fatalf("e-invoices = %+v", einvoices)
	}
	// Walk-in sales need none (India: B2B only).
	g.must(201, cashier, "POST", sales, cashSale([]map[string]any{{"productId": rice.ID, "quantity": 1}}, 10000), &s)
	if s.EInvoice != nil {
		t.Fatalf("walk-in e-invoice = %+v", s.EInvoice)
	}
}
