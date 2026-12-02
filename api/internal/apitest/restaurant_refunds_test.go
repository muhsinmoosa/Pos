package apitest

import (
	"testing"
)

// Refunds of paid restaurant bills: credit notes from the outlet's own series, by line and quantity (the service
// charge follows) or by amount, approvals and audit, store credit, points taken back, and the core reports.

type rRefund struct {
	ID, OrderID, CreditNoteNo, InvoiceNo, Method, VoucherCode, Reason, ApproverName string
	Amount, Taxable, Tax, RoundOff                                                  int64
	Lines                                                                           []struct {
		LineID, ChargeKind *string
		Quantity           float64
		Amount, Tax        int64
		Taxable            int64
		Components         []struct {
			Name   string
			Amount int64
		}
	}
}

func TestRestaurantRefunds(t *testing.T) {
	e := setup(t)
	f := e.newIndiaRestaurant()
	S := "/stores/" + f.sid + "/restaurant"
	BZ := "/businesses/" + f.bid
	var er errResp

	e.must(200, f.owner, "PUT", S+"/settings", map[string]any{"serviceChargeBps": 1000, "serviceChargeTypes": []string{"dine_in"},
		"serviceChargeTaxRateId": f.gst5, "serviceChargeTaxCode": "996331", "discountApprovalBps": 1000}, nil)
	e.must(200, f.owner, "PUT", BZ+"/settings/loyalty", map[string]any{"enabled": true, "spendPerPoint": 10000, "pointValue": 100,
		"minRedeem": 1, "expiryDays": 365}, nil)
	e.must(204, f.manager, "PUT", BZ+"/pin", map[string]any{"pin": "2468"}, nil)
	var cu customerResp
	e.must(201, f.owner, "POST", BZ+"/customers", map[string]any{"name": "Kochi Infotech", "phone": "9847011111", "taxId": "32AAACB1234C1Z2",
		"region": "32"}, &cu)

	// 2 × paneer tikka for the company: ₹419.00 + service ₹41.91 → ₹461.00 (+0.09), paid in cash; 4 points earned.
	var o rBill
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "dine_in", "tableId": f.t1, "customerId": cu.ID,
		"lines": []map[string]any{{"itemId": f.paneer, "quantity": 2}}}, &o)
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", nil, nil)
	refunds := S + "/orders/" + o.ID + "/refunds"
	one := map[string]any{"id": "7d1c4b2a-1111-4c3d-8e9f-0a1b2c3d4e5f", "method": "cash", "reason": "Too salty",
		"lines": []map[string]any{{"lineId": o.Lines[0].ID, "quantity": 1}}}
	if got := e.do(f.manager, "POST", refunds, one, &er); got != 422 || er.Field != "status" {
		t.Fatalf("refund a running order: %d %+v", got, er)
	}
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/bill", nil, &o)
	e.must(201, f.biller, "POST", S+"/orders/"+o.ID+"/payments", map[string]any{"method": "cash", "amount": 46100}, &o)
	if o.Status != "paid" || o.Total != 46100 || o.RoundOff != 9 {
		t.Fatalf("paid = %+v", o)
	}

	if got := e.do(f.waiter, "POST", refunds, one, nil); got != 403 {
		t.Fatalf("waiter refunds: %d", got)
	}
	if got := e.do(f.biller, "POST", refunds, one, nil); got != 403 {
		t.Fatalf("biller refunds without a PIN: %d", got)
	}
	noReason := map[string]any{"id": one["id"], "method": "cash", "lines": one["lines"], "approvalPin": "2468"}
	if got := e.do(f.biller, "POST", refunds, noReason, &er); got != 422 || er.Field != "reason" {
		t.Fatalf("no reason: %d %+v", got, er)
	}
	one["approvalPin"] = "2468"
	// One portion: ₹209.50 and its share of the service charge (₹20.96) → ₹230.46.
	var r rRefund
	e.must(201, f.biller, "POST", refunds, one, &r)
	if r.CreditNoteNo != "MAIN/CN/00001" || r.InvoiceNo != "MAIN/00001" || r.Amount != 23046 || r.RoundOff != 0 ||
		r.ApproverName != "manager" || len(r.Lines) != 2 || r.Lines[0].Amount != 20950 || r.Lines[0].Quantity != 1 ||
		r.Lines[1].ChargeKind == nil || *r.Lines[1].ChargeKind != "service" || r.Lines[1].Amount != 2096 {
		t.Fatalf("refund = %+v", r)
	}
	if l := r.Lines[0]; l.Taxable+l.Tax != l.Amount || len(l.Components) != 2 || l.Components[0].Amount+l.Components[1].Amount != l.Tax {
		t.Fatalf("line tax = %+v", l)
	}
	var again rRefund
	e.must(201, f.biller, "POST", refunds, one, &again) // resent: made once
	if again.ID != r.ID || again.CreditNoteNo != r.CreditNoteNo {
		t.Fatalf("resent = %+v", again)
	}
	two := map[string]any{"id": "7d1c4b2a-2222-4c3d-8e9f-0a1b2c3d4e5f", "method": "cash", "reason": "x", "approvalPin": "2468",
		"lines": []map[string]any{{"lineId": o.Lines[0].ID, "quantity": 2}}}
	if got := e.do(f.biller, "POST", refunds, two, &er); got != 422 || er.Field != "lines[0].quantity" {
		t.Fatalf("more than was sold: %d %+v", got, er)
	}
	// The rest as an amount: too much is refused; all of it gives back the round-off, as store credit.
	rest := map[string]any{"id": "7d1c4b2a-3333-4c3d-8e9f-0a1b2c3d4e5f", "amount": 23055, "storeCredit": true, "reason": "Complaint",
		"approvalPin": "2468"}
	if got := e.do(f.biller, "POST", refunds, rest, &er); got != 422 || er.Field != "amount" {
		t.Fatalf("too much: %d %+v", got, er)
	}
	rest["amount"] = 23054
	e.must(201, f.biller, "POST", refunds, rest, &r)
	if r.CreditNoteNo != "MAIN/CN/00002" || r.Amount != 23054 || r.RoundOff != 9 || r.Method != "voucher" || r.VoucherCode == "" ||
		len(r.Lines) != 2 || r.Lines[0].Amount != 20950 || r.Lines[1].Amount != 2095 {
		t.Fatalf("rest = %+v", r)
	}
	rest["id"] = "7d1c4b2a-4444-4c3d-8e9f-0a1b2c3d4e5f"
	rest["amount"] = 100
	if got := e.do(f.biller, "POST", refunds, rest, &er); got != 422 || er.Field != "status" {
		t.Fatalf("refunded in full: %d %+v", got, er)
	}
	var v struct{ Balance int64 }
	e.must(200, f.biller, "GET", BZ+"/vouchers/"+r.VoucherCode, nil, &v)
	if v.Balance != 23054 {
		t.Fatalf("store credit = %+v", v)
	}
	var after struct {
		Refunded int64
		Refunds  []struct{ CreditNoteNo string }
		Lines    []struct{ RefundedQuantity float64 }
	}
	e.must(200, f.biller, "GET", S+"/orders/"+o.ID, nil, &after)
	if after.Refunded != 46100 || len(after.Refunds) != 2 || after.Lines[0].RefundedQuantity != 1 {
		t.Fatalf("order after = %+v", after)
	}
	var c struct{ Points int64 }
	e.must(200, f.owner, "GET", BZ+"/customers/"+cu.ID, nil, &c)
	// 4 earned; the two refunds together take back exactly what the bill earned (1, then the cumulative rest: 3).
	if c.Points != 0 {
		t.Fatalf("points after the refunds = %d", c.Points)
	}

	// A part of another bill by amount, paid by card: tax in proportion, back to the card. No stock goes back.
	var o2 rBill
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway", "lines": []map[string]any{{"itemId": f.paneer, "quantity": 1}}}, &o2)
	e.must(200, f.waiter, "POST", S+"/orders/"+o2.ID+"/kot", nil, nil)
	e.must(200, f.waiter, "POST", S+"/orders/"+o2.ID+"/bill", nil, &o2)
	e.must(201, f.biller, "POST", S+"/orders/"+o2.ID+"/payments", map[string]any{"method": "card", "amount": o2.Total}, nil)
	e.must(201, f.manager, "POST", S+"/orders/"+o2.ID+"/refunds", map[string]any{"id": "7d1c4b2a-5555-4c3d-8e9f-0a1b2c3d4e5f",
		"amount": 10000, "method": "card", "reason": "Late"}, &r)
	var sum int64
	for _, l := range r.Lines {
		sum += l.Amount
		if l.Quantity != 0 {
			t.Fatalf("amount refund quantity = %+v", l)
		}
	}
	if r.CreditNoteNo != "MAIN/CN/00003" || r.Amount != 10000 || sum != 10000 || r.Taxable+r.Tax != 10000 || r.ApproverName != "" {
		t.Fatalf("amount refund = %+v", r)
	}
	var cn struct {
		Refund rRefund
		Seller struct{ LegalName, TaxID, TaxIDLabel, FoodLicence string }
	}
	e.must(200, f.biller, "GET", S+"/refunds/"+r.ID, nil, &cn)
	if cn.Refund.CreditNoteNo != "MAIN/CN/00003" || cn.Seller.LegalName != "Paragon Hotels LLP" || cn.Seller.TaxIDLabel != "GSTIN" {
		t.Fatalf("credit note = %+v", cn)
	}
	var list []rRefund
	e.must(200, f.biller, "GET", S+"/refunds", nil, &list)
	if len(list) != 3 {
		t.Fatalf("refunds today = %d", len(list))
	}

	var audit []struct{ Action string }
	e.must(200, f.owner, "GET", BZ+"/audit?action=restaurant.refund", nil, &audit)
	if len(audit) != 3 {
		t.Fatalf("audit = %+v", audit)
	}
	// The core reports count the credit notes; the company's go to GSTR-1 cdnr against the invoice.
	var sales struct {
		Invoices, CreditNotes int
		Gross, Returns, Net   int64
	}
	e.must(200, f.owner, "GET", BZ+"/reports/sales", nil, &sales)
	if sales.Invoices != 2 || sales.CreditNotes != 3 || sales.Returns != 46100+10000 || sales.Net != sales.Gross-sales.Returns {
		t.Fatalf("sales = %+v", sales)
	}
	var g struct {
		CDNR []struct {
			Ctin string
			Nt   []struct {
				Ntnum string `json:"nt_num"`
			}
		} `json:"cdnr"`
	}
	e.must(200, f.owner, "GET", BZ+"/reports/gstr1", nil, &g)
	if len(g.CDNR) != 1 || g.CDNR[0].Ctin != "32AAACB1234C1Z2" || len(g.CDNR[0].Nt) != 2 {
		t.Fatalf("gstr1 cdnr = %+v", g.CDNR)
	}
}
