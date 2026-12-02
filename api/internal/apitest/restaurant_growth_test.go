package apitest

import (
	"testing"
)

// Restaurant payments with the growth helpers: points, vouchers, a card terminal, points earned, the bill sent by
// message and the B2B e-invoice.
func TestRestaurantGrowthPayments(t *testing.T) {
	e := setup(t)
	f := e.newIndiaRestaurant()
	S := "/stores/" + f.sid + "/restaurant"
	BZ := "/businesses/" + f.bid
	var er errResp

	e.must(200, f.owner, "PUT", BZ+"/settings/loyalty", map[string]any{"enabled": true, "spendPerPoint": 10000, "pointValue": 100,
		"minRedeem": 1, "expiryDays": 365}, nil)
	e.must(200, f.owner, "PUT", BZ+"/settings/payments", map[string]any{"upiVpa": "paragon@okaxis", "terminal": "sandbox", "terminalId": "T1"}, nil)
	e.must(200, f.owner, "PUT", BZ+"/settings/einvoice", map[string]any{"enabled": true, "provider": "sandbox"}, nil)
	e.must(200, f.owner, "PUT", BZ+"/settings/messaging", map[string]any{"enabled": true, "channel": "whatsapp", "autoReceipt": true}, nil)
	var cu customerResp
	e.must(201, f.owner, "POST", BZ+"/customers", map[string]any{"name": "Kochi Infotech", "phone": "9847011111", "taxId": "32AAACB1234C1Z2",
		"region": "32", "messageOptIn": true}, &cu)

	bill := func(customer string) rBill {
		var o rBill
		e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway", "customerId": customer,
			"lines": []map[string]any{{"itemId": f.paneer, "quantity": 1}}}, &o)
		e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", nil, nil)
		e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/bill", nil, &o)
		return o
	}
	o := bill(cu.ID) // ₹220.00 with packaging and round-off
	if o.Total != 22000 {
		t.Fatalf("bill = %+v", o)
	}
	pay := S + "/orders/" + o.ID + "/payments"
	if got := e.do(f.biller, "POST", pay, map[string]any{"method": "points", "amount": 500}, &er); got != 409 || er.Field != "points" {
		t.Fatalf("points they don't have: %d %+v", got, er)
	}
	// A ₹50 gift voucher sold earlier pays part.
	var v struct{ Code string }
	e.must(201, f.biller, "POST", BZ+"/vouchers", map[string]any{"storeId": f.sid, "amount": 5000, "sold": true, "method": "cash"}, &v)
	if got := e.do(f.biller, "POST", pay, map[string]any{"method": "voucher", "amount": 5000, "voucherCode": "NOPE-0000"}, &er); got != 422 ||
		er.Field != "voucherCode" {
		t.Fatalf("unknown voucher: %d %+v", got, er)
	}
	e.must(201, f.biller, "POST", pay, map[string]any{"method": "voucher", "amount": 5000, "voucherCode": v.Code}, nil)
	// ₹100 on the card terminal: the intent must have succeeded and match.
	var intent struct{ ID, Status string }
	e.must(201, f.biller, "POST", "/stores/"+f.sid+"/payments", map[string]any{"method": "card", "amount": 10000, "refModule": "restaurant",
		"refId": o.ID}, &intent)
	e.must(200, f.biller, "GET", "/stores/"+f.sid+"/payments/"+intent.ID, nil, &intent)
	if got := e.do(f.biller, "POST", pay, map[string]any{"method": "card", "amount": 9000, "intentId": intent.ID}, nil); got != 422 {
		t.Fatalf("intent for another amount: %d", got)
	}
	e.must(201, f.biller, "POST", pay, map[string]any{"method": "card", "amount": 10000, "intentId": intent.ID}, nil)
	e.must(201, f.biller, "POST", pay, map[string]any{"method": "cash", "amount": 7000}, &o)
	var paid struct {
		Status       string
		PointsEarned int64
	}
	e.must(200, f.biller, "GET", S+"/orders/"+o.ID, nil, &paid)
	// Points on the ₹170 paid in money (not the voucher): 1 point per ₹100.
	if paid.Status != "paid" || paid.PointsEarned != 1 {
		t.Fatalf("paid = %+v", paid)
	}
	// The B2B bill was e-invoiced, and sent to the opted-in customer.
	var inv struct {
		EInvoice *struct{ IRN, Status string }
	}
	e.must(200, f.biller, "GET", S+"/orders/"+o.ID+"/invoice", nil, &inv)
	if inv.EInvoice == nil || inv.EInvoice.Status != "generated" || len(inv.EInvoice.IRN) != 64 {
		t.Fatalf("e-invoice = %+v", inv.EInvoice)
	}
	var msgs []struct{ Status, RefID string }
	e.must(200, f.owner, "GET", BZ+"/messages", nil, &msgs)
	if len(msgs) != 1 || msgs[0].Status != "sent" || msgs[0].RefID != o.ID {
		t.Fatalf("messages = %+v", msgs)
	}

	// The next bill: the point pays ₹1.
	o2 := bill(cu.ID)
	e.must(201, f.biller, "POST", S+"/orders/"+o2.ID+"/payments", map[string]any{"method": "points", "amount": 100}, &o2)
	if o2.Paid != 100 {
		t.Fatalf("points paid = %+v", o2)
	}
	// A walk-in's bill gets no e-invoice (B2C).
	o3 := bill("")
	e.must(201, f.biller, "POST", S+"/orders/"+o3.ID+"/payments", map[string]any{"method": "cash", "amount": 22000}, nil)
	e.must(200, f.biller, "GET", S+"/orders/"+o3.ID+"/invoice", nil, &inv)
	if inv.EInvoice != nil {
		t.Fatalf("B2C e-invoice = %+v", inv.EInvoice)
	}
}
