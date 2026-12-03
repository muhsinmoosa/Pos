package apitest

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

// Retail Phase 2 back office: batches with expiry, stock counts, transfers, purchasing and reorder suggestions.

type stockItem struct {
	Items []struct {
		Product  struct{ ID string }
		Quantity float64
	}
}

func (e *env) retailStock(u user, sid, q string) float64 {
	e.t.Helper()
	var inv stockItem
	e.must(200, u, "GET", "/stores/"+sid+"/retail/inventory?q="+q, nil, &inv)
	if len(inv.Items) != 1 {
		e.t.Fatalf("inventory %q = %+v", q, inv)
	}
	return inv.Items[0].Quantity
}

func TestRetailBatchesAndExpiry(t *testing.T) {
	e := setup(t)
	owner, cashier := newUser("owner"), newUser("cashier")
	bid, sid := e.newBusiness(owner, true)
	e.must(200, cashier, "GET", "/me", nil, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	milk := e.product(owner, bid, map[string]any{"name": "Milk", "price": 3000, "trackBatches": true})
	ist := time.FixedZone("IST", 19800)
	yesterday := time.Now().In(ist).AddDate(0, 0, -1).Format("2006-01-02")
	soon := time.Now().In(ist).AddDate(0, 0, 5).Format("2006-01-02")
	adj := "/stores/" + sid + "/retail/inventory/adjustments"
	e.must(200, owner, "POST", adj, map[string]any{"productId": milk.ID, "change": 10, "reason": "receive", "batchNo": "B1", "expiresOn": yesterday}, nil)
	e.must(200, owner, "POST", adj, map[string]any{"productId": milk.ID, "change": 5, "reason": "receive", "batchNo": "B2", "expiresOn": soon}, nil)

	// First expiry first out, skipping expired batches.
	var s retailSale
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": milk.ID, "quantity": 3}}, 9000), &s)
	type batch struct {
		ID, BatchNo, Status string
		Quantity            float64
	}
	var bs []batch
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/batches?productId="+milk.ID, nil, &bs)
	if len(bs) != 2 || bs[0].BatchNo != "B1" || bs[0].Quantity != 10 || bs[0].Status != "expired" || bs[1].Quantity != 2 || bs[1].Status != "near_expiry" {
		t.Fatalf("batches = %+v", bs)
	}
	// Only expired stock left for part of it: blocked by default, sold when the business only warns.
	var er errResp
	more := cashSale([]map[string]any{{"productId": milk.ID, "quantity": 3}}, 9000)
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales", more, &er); got != 409 || er.Field != "lines" {
		t.Fatalf("expired stock: %d %+v", got, er)
	}
	var catalog struct {
		Items []struct {
			ExpiredStock float64
			NextExpiry   *string
		}
	}
	e.must(200, cashier, "GET", "/stores/"+sid+"/retail/catalog", nil, &catalog)
	if catalog.Items[0].ExpiredStock != 10 || catalog.Items[0].NextExpiry == nil {
		t.Fatalf("catalog = %+v", catalog)
	}
	e.must(200, owner, "PUT", "/businesses/"+bid+"/retail/settings", map[string]any{"discountApprovalBps": 1000, "expiredPolicy": "warn"}, nil)
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", more, nil)
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/batches?status=expired", nil, &bs)
	if len(bs) != 1 || bs[0].Quantity != 9 {
		t.Fatalf("expired report = %+v", bs)
	}
	// A refund goes back to the batch it came from; expired stock is written off by batch.
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/sales/"+s.ID+"/refunds", map[string]any{"id": uuid.NewString(), "method": "cash",
		"lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}}, nil)
	e.must(200, owner, "POST", adj, map[string]any{"productId": milk.ID, "change": 9, "reason": "expired", "batchId": bs[0].ID}, nil)
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/batches?productId="+milk.ID, nil, &bs)
	if len(bs) != 1 || bs[0].BatchNo != "B2" || bs[0].Quantity != 1 {
		t.Fatalf("after write-off = %+v", bs)
	}
	if q := e.retailStock(owner, sid, "milk"); q != 1 {
		t.Fatalf("milk stock = %v", q)
	}
	if got := e.do(cashier, "GET", "/stores/"+sid+"/retail/batches", nil, nil); got != 403 {
		t.Fatalf("cashier expiry report: %d", got)
	}
}

func TestRetailCountsAndTransfers(t *testing.T) {
	e := setup(t)
	owner, cashier, op := newUser("owner"), newUser("cashier"), newUser("op")
	bid, sid := e.newBusiness(owner, true)
	e.must(200, cashier, "GET", "/me", nil, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	pens := e.product(owner, bid, map[string]any{"name": "Pens", "price": 1000, "cost": 600, "barcode": "PEN1",
		"barcodes": []map[string]any{{"barcode": "PEN10", "label": "Box of 10", "packSize": 10}}})
	e.must(200, owner, "POST", "/stores/"+sid+"/retail/inventory/adjustments", map[string]any{"productId": pens.ID, "change": 30, "reason": "receive"}, nil)

	// A count: staff scan, a sale happens meanwhile, the manager applies the variance.
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/counts", map[string]any{"name": "Aisle 3"}, nil); got != 403 {
		t.Fatalf("cashier opens a count: %d", got)
	}
	var c struct {
		ID, Status    string
		Number        int64
		VarianceValue int64
		Lines         []struct {
			Expected, Counted, Variance float64
		}
	}
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/counts", map[string]any{"name": "Aisle 3"}, &c)
	items := "/stores/" + sid + "/retail/counts/" + c.ID + "/items"
	var line struct{ Counted, Expected float64 }
	e.must(200, cashier, "POST", items, map[string]any{"code": "PEN10"}, &line)
	e.must(200, cashier, "POST", items, map[string]any{"code": "PEN10"}, &line)
	e.must(200, cashier, "POST", items, map[string]any{"code": "PEN1"}, &line)
	if line.Counted != 21 || line.Expected != 30 {
		t.Fatalf("counted = %+v", line)
	}
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": pens.ID, "quantity": 2}}, 2000), nil)
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/counts/"+c.ID+"/apply", nil, nil); got != 403 {
		t.Fatalf("cashier applies: %d", got)
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/counts/"+c.ID, nil, &c)
	if len(c.Lines) != 1 || c.Lines[0].Variance != -9 || c.VarianceValue != -5400 {
		t.Fatalf("variance = %+v", c)
	}
	e.must(200, owner, "POST", "/stores/"+sid+"/retail/counts/"+c.ID+"/apply", nil, &c)
	if c.Status != "applied" {
		t.Fatalf("count = %+v", c)
	}
	if q := e.retailStock(owner, sid, "pens"); q != 30-2-9 {
		t.Fatalf("stock after count = %v", q)
	}
	var er errResp
	if got := e.do(cashier, "POST", items, map[string]any{"code": "PEN1"}, &er); got != 409 {
		t.Fatalf("count after apply: %d", got)
	}

	// Transfers need a second store (Pro).
	e.must(200, op, "PUT", "/platform/businesses/"+bid+"/plan", map[string]any{"plan": "pro"}, nil)
	var north storeResp
	e.must(201, owner, "POST", "/businesses/"+bid+"/stores", map[string]any{"name": "North", "code": "N1", "timezone": "Asia/Kolkata"}, &north)
	var tr struct {
		ID, Status, TransferNo string
		Lines                  []struct {
			Sent        float64
			Received    *float64
			Discrepancy float64
		}
	}
	send := map[string]any{"toStoreId": north.ID, "lines": []map[string]any{{"productId": pens.ID, "quantity": 5}}}
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/transfers", send, nil); got != 403 {
		t.Fatalf("cashier sends: %d", got)
	}
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/transfers", send, &tr)
	if tr.Status != "in_transit" || tr.TransferNo != "MAIN-T000001" {
		t.Fatalf("sent = %+v", tr)
	}
	if got := e.do(owner, "POST", "/stores/"+sid+"/retail/transfers/"+tr.ID+"/receive", map[string]any{}, &er); got != 409 {
		t.Fatalf("receiving at the sender: %d", got)
	}
	e.must(200, owner, "POST", "/stores/"+north.ID+"/retail/transfers/"+tr.ID+"/receive",
		map[string]any{"lines": []map[string]any{{"productId": pens.ID, "quantity": 4}}}, &tr)
	if tr.Status != "received" || *tr.Lines[0].Received != 4 || tr.Lines[0].Discrepancy != 1 {
		t.Fatalf("received = %+v", tr)
	}
	if e.retailStock(owner, sid, "pens") != 14 || e.retailStock(owner, north.ID, "pens") != 4 {
		t.Fatal("stock after transfer")
	}
	if got := e.do(owner, "POST", "/stores/"+north.ID+"/retail/transfers/"+tr.ID+"/receive", map[string]any{}, nil); got != 409 {
		t.Fatalf("received twice: %d", got)
	}
	// Cancelled in transit: the stock comes back.
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/transfers", send, &tr)
	e.must(200, owner, "POST", "/stores/"+sid+"/retail/transfers/"+tr.ID+"/cancel", nil, &tr)
	if tr.Status != "cancelled" || e.retailStock(owner, sid, "pens") != 14 {
		t.Fatalf("cancelled = %+v", tr)
	}
	var list []struct {
		ID, Status string
		LineCount  int
		Short      bool
	}
	e.must(200, owner, "GET", "/stores/"+north.ID+"/retail/transfers?direction=in", nil, &list)
	// Newest first: the cancelled one, then the one received 1 short.
	if len(list) != 2 || list[0].LineCount != 1 || list[0].Short || list[1].LineCount != 1 || !list[1].Short {
		t.Fatalf("incoming = %+v", list)
	}
}

func TestRetailPurchasing(t *testing.T) {
	e := setup(t)
	owner, manager, cashier := newUser("owner"), newUser("manager"), newUser("cashier")
	bid, sid := e.newBusiness(owner, false)
	for _, u := range []user{manager, cashier} {
		e.must(200, u, "GET", "/me", nil, nil)
	}
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": manager.email, "role": "manager"}, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	rice := e.product(owner, bid, map[string]any{"name": "Rice", "unit": "kg", "price": 7000, "cost": 5000, "taxRateBps": 500})
	ghee := e.product(owner, bid, map[string]any{"name": "Ghee", "price": 60000, "trackBatches": true})
	sugar := e.product(owner, bid, map[string]any{"name": "Sugar", "unit": "kg", "price": 4500, "cost": 4000})
	var su struct {
		ID      string
		Balance int64
	}
	e.must(201, owner, "POST", "/businesses/"+bid+"/suppliers", map[string]any{"name": "Agro Traders"}, &su)

	// Purchase order, sent; cashiers can't buy.
	po := map[string]any{"supplierId": su.ID, "status": "sent", "lines": []map[string]any{{"productId": rice.ID, "quantity": 100}}}
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/purchase-orders", po, nil); got != 403 {
		t.Fatalf("cashier orders: %d", got)
	}
	var o struct {
		ID, Status, PONo string
		Total            int64
		Lines            []struct{ Received float64 }
	}
	e.must(201, manager, "POST", "/stores/"+sid+"/retail/purchase-orders", po, &o)
	if o.Status != "sent" || o.Total != 500000 || o.PONo != "MAIN-PO000001" {
		t.Fatalf("po = %+v", o)
	}
	if got := e.do(manager, "PUT", "/stores/"+sid+"/retail/purchase-orders/"+o.ID, po, nil); got != 409 {
		t.Fatalf("editing a sent order: %d", got)
	}

	// Goods received against it: 60 billed + 6 free, freight spread into the landed cost, the bill posted.
	exp := time.Now().AddDate(0, 6, 0).Format("2006-01-02")
	var g struct {
		ID, GRNNo                     string
		Subtotal, Tax, Charges, Total int64
		Lines                         []struct {
			ID         string
			LandedCost int64
			BatchID    *string
		}
	}
	e.must(201, manager, "POST", "/stores/"+sid+"/retail/grns", map[string]any{"supplierId": su.ID, "poId": o.ID, "billNo": "AT-991",
		"charges": 6600, "lines": []map[string]any{
			{"productId": rice.ID, "quantity": 60, "free": 6, "cost": 5000},
			{"productId": ghee.ID, "quantity": 10, "cost": 40000, "batchNo": "GH-7", "expiresOn": exp}}}, &g)
	// rice: taxable 300000, 5% = 15000; ghee: 400000, no tax; charges 6600 → rice 2829, ghee 3771
	if g.Subtotal != 700000 || g.Tax != 15000 || g.Total != 721600 || g.Lines[0].LandedCost != (300000+2829)*1000/66000 ||
		g.Lines[1].BatchID == nil || g.Lines[1].LandedCost != 40377 {
		t.Fatalf("grn = %+v", g)
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/suppliers/"+su.ID, nil, &su)
	if su.Balance != 721600 {
		t.Fatalf("supplier balance = %d", su.Balance)
	}
	var p struct{ Cost int64 }
	e.must(200, owner, "GET", "/businesses/"+bid+"/retail/products/"+rice.ID, nil, &p)
	if p.Cost != g.Lines[0].LandedCost || e.retailStock(owner, sid, "rice") != 66 {
		t.Fatalf("rice cost %d stock", p.Cost)
	}
	e.must(200, manager, "GET", "/stores/"+sid+"/retail/purchase-orders/"+o.ID, nil, &o)
	if o.Status != "partly_received" || o.Lines[0].Received != 66 {
		t.Fatalf("po after grn = %+v", o)
	}

	// A purchase return (debit note) from the GRN: stock out, comes off what we owe.
	var r struct {
		DebitNoteNo         string
		Taxable, Tax, Total int64
	}
	e.must(201, manager, "POST", "/stores/"+sid+"/retail/purchase-returns", map[string]any{"supplierId": su.ID, "grnId": g.ID,
		"reason": "Damaged bags", "lines": []map[string]any{{"grnLineId": g.Lines[0].ID, "quantity": 6}}}, &r)
	if r.Taxable != 30000 || r.Tax != 1500 || r.Total != 31500 || r.DebitNoteNo != "MAIN-DN000001" {
		t.Fatalf("return = %+v", r)
	}
	var er errResp
	if got := e.do(manager, "POST", "/stores/"+sid+"/retail/purchase-returns", map[string]any{"supplierId": su.ID, "grnId": g.ID,
		"lines": []map[string]any{{"grnLineId": g.Lines[0].ID, "quantity": 61}}}, &er); got != 422 {
		t.Fatalf("returning more than received: %d", got)
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/suppliers/"+su.ID, nil, &su)
	if su.Balance != 721600-31500 || e.retailStock(owner, sid, "rice") != 60 {
		t.Fatalf("after return: %d", su.Balance)
	}

	// Reorder suggestions: below the reorder level, and from recent sales; turned into a draft order.
	e.must(200, owner, "PUT", "/stores/"+sid+"/retail/inventory/"+sugar.ID, map[string]any{"priceOverride": nil, "reorderLevel": 20}, nil)
	e.must(200, owner, "POST", "/stores/"+sid+"/retail/inventory/adjustments", map[string]any{"productId": sugar.ID, "change": 5, "reason": "receive"}, nil)
	var sg []struct {
		ProductID string
		Suggested float64
	}
	e.must(200, manager, "GET", "/stores/"+sid+"/retail/reorder", nil, &sg)
	if len(sg) != 1 || sg[0].ProductID != sugar.ID || sg[0].Suggested != 15 {
		t.Fatalf("suggestions = %+v", sg)
	}
	var draft struct {
		Status string
		Lines  []struct {
			ProductID string
			Quantity  float64
			Cost      int64
		}
	}
	e.must(201, manager, "POST", "/stores/"+sid+"/retail/reorder/draft", map[string]any{"supplierId": su.ID}, &draft)
	if draft.Status != "draft" || len(draft.Lines) != 1 || draft.Lines[0].Quantity != 15 || draft.Lines[0].Cost != 4000 {
		t.Fatalf("draft = %+v", draft)
	}
	var grns []struct{ ID string }
	e.must(200, manager, "GET", "/stores/"+sid+"/retail/grns?supplierId="+su.ID, nil, &grns)
	if len(grns) != 1 {
		t.Fatalf("grns = %+v", grns)
	}
}
