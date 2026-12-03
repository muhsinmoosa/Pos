package apitest

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/business"
)

// Dashboard alerts: core (dues over limit, cash variance, many refunds) plus retail and restaurant (module.Alerter).

type alertResp struct {
	Module, Kind, Severity, StoreID, StoreName, Title, Detail, Target string
	Count                                                             int
}

func alertByKind(l []alertResp, module, kind string) *alertResp {
	for i := range l {
		if l[i].Module == module && l[i].Kind == kind {
			return &l[i]
		}
	}
	return nil
}

func TestAlertsCoreAndRetail(t *testing.T) {
	g := setupGrowth(t)
	bid, sid, owner, manager, cashier := g.indianShop("IN", "")
	B := "/businesses/" + bid
	var l []alertResp
	g.must(200, owner, "GET", B+"/alerts", nil, &l)
	if len(l) != 0 {
		t.Fatalf("nothing yet = %+v", l)
	}
	if got := g.do(cashier, "GET", B+"/alerts", nil, nil); got != 403 {
		t.Fatalf("cashier = %d", got)
	}
	if got := g.do(manager, "GET", B+"/alerts", nil, nil); got != 403 {
		t.Fatalf("manager, whole business = %d", got)
	}

	// Core: a customer over their credit limit, a shift closed 600.00 over, five refunds today.
	var cu struct{ ID string }
	g.must(201, owner, "POST", B+"/customers", map[string]any{"name": "Asha", "phone": "9847012345", "creditLimit": 10000}, &cu)
	g.must(201, owner, "POST", B+"/customers/"+cu.ID+"/adjustments", map[string]any{"amount": 25000, "note": "opening"}, nil)
	var sh struct{ ID string }
	g.must(201, cashier, "POST", "/stores/"+sid+"/shifts", map[string]any{"openingFloat": 100000}, &sh)
	g.must(200, cashier, "POST", "/stores/"+sid+"/shifts/"+sh.ID+"/close", map[string]any{"countedCash": 160000}, nil)
	for i := 0; i < 5; i++ {
		if err := g.tx(func(tx pgx.Tx) error {
			return g.biz.Audit(context.Background(), tx, business.AuditEntry{BusinessID: bid, StoreID: sid, Action: "retail.refund", Amount: 100})
		}); err != nil {
			t.Fatal(err)
		}
	}

	// Retail: sugar below its reorder level, salt out of stock, an expired and a near-expiry batch.
	product := func(name string, batches bool) string {
		return g.product(owner, bid, map[string]any{"name": name, "price": 3000, "trackBatches": batches}).ID
	}
	sugar, salt, milk := product("Sugar", false), product("Salt", false), product("Milk", true)
	inv := "/stores/" + sid + "/retail/inventory/"
	g.must(200, owner, "PUT", inv+sugar, map[string]any{"priceOverride": nil, "reorderLevel": 20}, nil)
	g.must(200, owner, "PUT", inv+salt, map[string]any{"priceOverride": nil, "reorderLevel": 5}, nil)
	adj := inv + "adjustments"
	g.must(200, owner, "POST", adj, map[string]any{"productId": sugar, "change": 5, "reason": "receive"}, nil)
	ist := time.FixedZone("IST", 19800)
	g.must(200, owner, "POST", adj, map[string]any{"productId": milk, "change": 10, "reason": "receive", "batchNo": "B1",
		"expiresOn": time.Now().In(ist).AddDate(0, 0, -2).Format("2006-01-02")}, nil)
	g.must(200, owner, "POST", adj, map[string]any{"productId": milk, "change": 5, "reason": "receive", "batchNo": "B2",
		"expiresOn": time.Now().In(ist).AddDate(0, 0, 5).Format("2006-01-02")}, nil)

	g.must(200, owner, "GET", B+"/alerts", nil, &l)
	want := map[string]string{
		"core/dues_over_limit":   "critical",
		"core/cash_variance":     "warning",
		"core/many_refunds":      "warning",
		"retail/low_stock":       "critical", // salt is out
		"retail/expired_batches": "critical",
		"retail/near_expiry":     "warning",
	}
	if len(l) != len(want) {
		t.Fatalf("alerts = %+v", l)
	}
	for k, sev := range want {
		var mod, kind string
		for i := range k {
			if k[i] == '/' {
				mod, kind = k[:i], k[i+1:]
			}
		}
		a := alertByKind(l, mod, kind)
		if a == nil || a.Severity != sev || a.Target == "" {
			t.Fatalf("%s = %+v in %+v", k, a, l)
		}
	}
	if l[0].Severity != "critical" || l[len(l)-1].Severity != "warning" {
		t.Fatalf("order = %+v", l)
	}
	low := alertByKind(l, "retail", "low_stock")
	if low.Count != 2 || low.StoreID != sid || low.StoreName != "Main" || low.Detail != "Salt, Sugar" {
		t.Fatalf("low = %+v", low)
	}
	if a := alertByKind(l, "core", "many_refunds"); a.Count != 5 || a.StoreID != sid {
		t.Fatalf("refunds = %+v", a)
	}

	// A store manager sees their store's alerts only (customer alerts are business-wide).
	g.must(200, manager, "GET", B+"/alerts?storeId="+sid, nil, &l)
	if len(l) != len(want)-1 || alertByKind(l, "core", "dues_over_limit") != nil {
		t.Fatalf("store alerts = %+v", l)
	}
	if got := g.do(cashier, "GET", B+"/alerts?storeId="+sid, nil, nil); got != 403 {
		t.Fatalf("cashier store = %d", got)
	}
}

func TestAlertsRestaurant(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	op := newUser("op")
	S := "/stores/" + f.sid + "/restaurant"
	var l []alertResp
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/alerts", nil, &l)
	if len(l) != 0 {
		t.Fatalf("nothing yet = %+v", l)
	}
	// Chicken (0.5 kg) below its 2 kg reorder level.
	e.must(200, f.owner, "POST", S+"/stock/adjustments", map[string]any{"ingredientId": f.chicken, "reorderLevel": 2}, nil)

	// A central kitchen with an indent to review and a transfer for the outlet to receive.
	e.must(200, op, "PUT", "/platform/businesses/"+f.bid+"/plan", map[string]any{"plan": "pro"}, nil)
	var ck storeResp
	e.must(201, f.owner, "POST", "/businesses/"+f.bid+"/stores", map[string]any{"name": "Central kitchen", "code": "CK",
		"timezone": "Asia/Kolkata"}, &ck)
	CK := "/stores/" + ck.ID + "/restaurant"
	e.must(200, f.owner, "POST", CK+"/stock/adjustments", map[string]any{"ingredientId": f.rice, "change": 5, "reason": "purchase"}, nil)
	e.must(200, f.owner, "PUT", CK+"/settings", map[string]any{"centralKitchen": true, "discountApprovalBps": 1000}, nil)
	e.must(201, f.owner, "POST", S+"/indents", map[string]any{"kitchenId": ck.ID,
		"lines": []map[string]any{{"ingredientId": f.rice, "quantity": 1}}}, nil)
	e.must(201, f.owner, "POST", CK+"/kitchen-transfers", map[string]any{"toStoreId": f.sid,
		"lines": []map[string]any{{"ingredientId": f.rice, "quantity": 1}}}, nil)

	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/alerts", nil, &l)
	low := alertByKind(l, "restaurant", "low_stock")
	ind := alertByKind(l, "restaurant", "indents_pending")
	tr := alertByKind(l, "restaurant", "transfers_to_receive")
	if len(l) != 3 || low == nil || low.Count != 1 || low.Detail != "Chicken" || low.StoreID != f.sid || low.Severity != "warning" ||
		ind == nil || ind.StoreID != ck.ID || ind.Target != "restaurant.indents" || tr == nil || tr.StoreID != f.sid {
		t.Fatalf("alerts = %+v", l)
	}
	// Only the kitchen's.
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/alerts?storeId="+ck.ID, nil, &l)
	if len(l) != 1 || l[0].Kind != "indents_pending" {
		t.Fatalf("kitchen alerts = %+v", l)
	}
}
