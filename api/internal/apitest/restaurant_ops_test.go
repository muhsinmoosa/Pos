package apitest

import (
	"testing"
	"time"
)

// Restaurant Phase 3: QR table ordering, reservations and waitlist, ingredient purchasing, prep production,
// wastage and the day-end stock count.

func TestRestaurantQROrdering(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	S := "/stores/" + f.sid + "/restaurant"

	if got := e.do(f.waiter, "POST", S+"/tables/"+f.t1+"/qr", nil, nil); got != 403 {
		t.Fatalf("waiter makes a QR code: %d", got)
	}
	var qr struct{ Token, Path string }
	e.must(200, f.owner, "POST", S+"/tables/"+f.t1+"/qr", nil, &qr)
	if qr.Path != "/public/restaurant/qr/"+qr.Token {
		t.Fatalf("qr = %+v", qr)
	}
	guest := user{}
	// Off until the outlet turns QR ordering on.
	if got := e.do(guest, "GET", qr.Path+"/menu", nil, nil); got != 404 {
		t.Fatalf("menu with QR ordering off: %d", got)
	}
	e.must(200, f.owner, "PUT", S+"/settings", map[string]any{"qrOrdering": true, "discountApprovalBps": 1000}, nil)
	if got := e.do(guest, "GET", qr.Path, nil, nil); got != 200 {
		t.Fatalf("guest page: %d", got)
	}
	if got := e.do(guest, "GET", "/public/restaurant/qr/not-a-token/menu", nil, nil); got != 404 {
		t.Fatalf("wrong token: %d", got)
	}
	var menu struct {
		Table string
		Items []struct{ ID, Name string }
	}
	e.must(200, guest, "GET", qr.Path+"/menu", nil, &menu)
	if menu.Table != "T1" || len(menu.Items) != 3 {
		t.Fatalf("guest menu = %+v", menu)
	}

	// The guest orders: a new order opens on T1 with lines waiting for a waiter.
	var g struct {
		Lines []struct{ Name, Status string }
	}
	e.must(201, guest, "POST", qr.Path+"/order", map[string]any{"lines": []map[string]any{{"itemId": f.fries, "quantity": 2},
		{"itemId": f.colaItem, "quantity": 1}}}, &g)
	if len(g.Lines) != 2 || g.Lines[0].Status != "waiting" {
		t.Fatalf("guest order = %+v", g)
	}
	var floor []struct {
		Table struct{ Name string }
		Order *struct {
			ID         string
			GuestLines int
			Unsent     int
		}
	}
	e.must(200, f.waiter, "GET", S+"/floor", nil, &floor)
	var oid string
	for _, ft := range floor {
		if ft.Table.Name == "T1" {
			if ft.Order == nil || ft.Order.GuestLines != 2 || ft.Order.Unsent != 0 {
				t.Fatalf("floor T1 = %+v", ft.Order)
			}
			oid = ft.Order.ID
		}
	}
	if got := e.do(f.waiter, "POST", S+"/orders/"+oid+"/kot", nil, nil); got != 422 {
		t.Fatalf("kot before accepting: %d", got)
	}
	var o rCheck
	e.must(200, f.waiter, "GET", S+"/orders/"+oid, nil, &o)
	e.must(200, f.waiter, "POST", S+"/orders/"+oid+"/guest-lines", map[string]any{"accept": []string{o.Lines[0].ID},
		"reject": []string{o.Lines[1].ID}}, &o)
	e.must(200, f.waiter, "POST", S+"/orders/"+oid+"/kot", nil, &o)
	if len(o.Kots) != 1 || !o.Lines[1].Voided || o.Total != 24000 {
		t.Fatalf("accepted = %+v", o)
	}
	e.must(200, guest, "GET", qr.Path+"/order", nil, &g)
	if g.Lines[0].Status != "in_kitchen" || g.Lines[1].Status != "rejected" {
		t.Fatalf("guest view = %+v", g)
	}
	// More from the same table joins the running order; once billed, guests ask the waiter.
	e.must(201, guest, "POST", qr.Path+"/order", map[string]any{"lines": []map[string]any{{"itemId": f.colaItem, "quantity": 1}}}, nil)
	e.must(200, f.waiter, "GET", S+"/orders/"+oid, nil, &o)
	if len(o.Lines) != 3 || !o.Lines[2].Guest || o.Lines[2].Accepted {
		t.Fatalf("second guest order = %+v", o.Lines)
	}
	e.must(200, f.waiter, "POST", S+"/orders/"+oid+"/guest-lines", map[string]any{"reject": []string{o.Lines[2].ID}}, nil)
	e.must(200, f.waiter, "POST", S+"/orders/"+oid+"/bill", nil, nil)
	if got := e.do(guest, "POST", qr.Path+"/order", map[string]any{"lines": []map[string]any{{"itemId": f.fries, "quantity": 1}}}, nil); got != 409 {
		t.Fatalf("ordering on a billed table: %d", got)
	}
	// A new code stops the old one.
	e.must(200, f.owner, "POST", S+"/tables/"+f.t1+"/qr", nil, nil)
	if got := e.do(guest, "GET", qr.Path+"/menu", nil, nil); got != 404 {
		t.Fatalf("old code: %d", got)
	}
}

func TestRestaurantReservations(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	S := "/stores/" + f.sid + "/restaurant"
	tonight := time.Now().UTC().Format(time.RFC3339) // today in any time zone

	var res struct {
		ID, Status string
		TableID    *string
		OrderID    *string
	}
	e.must(201, f.waiter, "POST", S+"/reservations", map[string]any{"kind": "reservation", "name": "Meera", "phone": "98470 00000",
		"partySize": 4, "reservedFor": tonight, "tableId": f.t1, "notes": "Birthday"}, &res)
	if res.Status != "booked" {
		t.Fatalf("reservation = %+v", res)
	}
	if got := e.do(f.waiter, "POST", S+"/reservations", map[string]any{"kind": "reservation", "name": "X", "partySize": 2}, nil); got != 422 {
		t.Fatalf("reservation without a time: %d", got)
	}
	var wait struct{ ID, Status string }
	e.must(201, f.waiter, "POST", S+"/reservations", map[string]any{"kind": "waitlist", "name": "Walk-in", "partySize": 2, "quotedWait": 20}, &wait)
	var list []struct{ Name, Kind string }
	e.must(200, f.chef, "GET", S+"/reservations?active=true", nil, &list)
	if len(list) != 2 {
		t.Fatalf("today = %+v", list)
	}
	// Seating opens a dine-in order on the booked table; the waitlist party can't take the same table.
	e.must(200, f.waiter, "POST", S+"/reservations/"+res.ID+"/seat", nil, &res)
	if res.Status != "seated" || res.OrderID == nil {
		t.Fatalf("seated = %+v", res)
	}
	var o struct {
		Covers int
		Table  struct{ Name string }
	}
	e.must(200, f.waiter, "GET", S+"/orders/"+*res.OrderID, nil, &o)
	if o.Covers != 4 || o.Table.Name != "T1" {
		t.Fatalf("seated order = %+v", o)
	}
	if got := e.do(f.waiter, "POST", S+"/reservations/"+wait.ID+"/seat", map[string]any{"tableId": f.t1}, nil); got != 409 {
		t.Fatalf("seat at a busy table: %d", got)
	}
	e.must(200, f.waiter, "POST", S+"/reservations/"+wait.ID+"/seat", map[string]any{"tableId": f.t2}, nil)
	if got := e.do(f.waiter, "PUT", S+"/reservations/"+wait.ID, map[string]any{"name": "Walk-in", "partySize": 2, "status": "cancelled"}, nil); got != 422 {
		t.Fatalf("cancel a seated party: %d", got)
	}
	var later struct{ ID string }
	e.must(201, f.waiter, "POST", S+"/reservations", map[string]any{"kind": "waitlist", "name": "Late", "partySize": 3}, &later)
	e.must(200, f.waiter, "PUT", S+"/reservations/"+later.ID, map[string]any{"name": "Late", "partySize": 3, "status": "no_show"}, &wait)
	if wait.Status != "no_show" {
		t.Fatalf("no show = %+v", wait)
	}
}

func TestRestaurantPurchasingAndPrep(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	B, S := "/businesses/"+f.bid+"/restaurant", "/stores/"+f.sid+"/restaurant"
	var er errResp

	var sup, other struct {
		ID      string
		Balance int64
	}
	e.must(201, f.owner, "POST", "/businesses/"+f.bid+"/suppliers", map[string]any{"name": "Kerala Poultry"}, &sup)
	e.must(201, f.owner, "POST", "/businesses/"+f.bid+"/suppliers", map[string]any{"name": "Rice Traders"}, &other)
	po := map[string]any{"supplierId": sup.ID, "expectedOn": "2026-12-05",
		"lines": []map[string]any{{"ingredientId": f.chicken, "quantity": 4, "unitCost": 25000}, {"ingredientId": f.rice, "quantity": 5, "unitCost": 9000}}}
	if got := e.do(f.waiter, "POST", S+"/purchase-orders", po, nil); got != 403 {
		t.Fatalf("waiter orders stock: %d", got)
	}
	var p struct {
		ID, PONo, Status string
		Total            int64
		Lines            []struct{ Received float64 }
	}
	e.must(201, f.owner, "POST", S+"/purchase-orders", po, &p)
	if p.PONo != "MAIN/PO/00001" || p.Total != 145000 || p.Status != "open" {
		t.Fatalf("po = %+v", p)
	}
	if got := e.do(f.owner, "POST", S+"/goods-receipts", map[string]any{"supplierId": other.ID, "purchaseOrderId": p.ID,
		"lines": []map[string]any{{"ingredientId": f.chicken, "quantity": 1, "unitCost": 1}}}, &er); got != 422 || er.Field != "supplierId" {
		t.Fatalf("receipt from another supplier: %d %+v", got, er)
	}
	// The chicken arrives (at a new price) with 5% tax on the bill; the rice comes later.
	var grn struct {
		GRNNo string
		Total int64
	}
	e.must(201, f.owner, "POST", S+"/goods-receipts", map[string]any{"supplierId": sup.ID, "purchaseOrderId": p.ID, "supplierBillNo": "KP-881",
		"tax": 5200, "lines": []map[string]any{{"ingredientId": f.chicken, "quantity": 4, "unitCost": 26000}}}, &grn)
	if grn.GRNNo != "MAIN/GRN/00001" || grn.Total != 104000+5200 {
		t.Fatalf("grn = %+v", grn)
	}
	e.must(200, f.owner, "GET", S+"/purchase-orders/"+p.ID, nil, &p)
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/suppliers/"+sup.ID, nil, &sup)
	if p.Status != "partial" || p.Lines[0].Received != 4 || sup.Balance != 109200 || e.stockOf(f.owner, f.sid, f.chicken) != 4.5 {
		t.Fatalf("after receipt: po %+v supplier %+v chicken %v", p, sup, e.stockOf(f.owner, f.sid, f.chicken))
	}
	var ings []struct {
		ID   string
		Cost int64
	}
	e.must(200, f.owner, "GET", B+"/ingredients", nil, &ings)
	for _, g := range ings {
		if g.ID == f.chicken && g.Cost != 26000 {
			t.Fatalf("chicken cost = %d", g.Cost)
		}
	}
	if got := e.do(f.owner, "POST", S+"/purchase-orders/"+p.ID+"/cancel", nil, nil); got != 422 {
		t.Fatalf("cancel a part-received order: %d", got)
	}

	// Prep: a gravy made in 2 l batches from 1 kg chicken and 0.5 kg rice (for the test's sake).
	var gravy struct {
		ID         string
		PrepRecipe []struct{ Name string }
	}
	e.must(201, f.owner, "POST", B+"/ingredients", map[string]any{"name": "Chicken gravy", "unit": "l", "prep": true, "yield": 2,
		"prepRecipe": []map[string]any{{"ingredientId": f.chicken, "quantity": 1}, {"ingredientId": f.rice, "quantity": 0.5}}}, &gravy)
	if len(gravy.PrepRecipe) != 2 {
		t.Fatalf("gravy = %+v", gravy)
	}
	if got := e.do(f.owner, "POST", S+"/production", map[string]any{"ingredientId": f.rice, "quantity": 1}, nil); got != 422 {
		t.Fatalf("producing a raw ingredient: %d", got)
	}
	var made struct {
		Quantity float64
		Cost     int64
	}
	// 3 l: 1.5 kg chicken (₹390) and 0.75 kg rice (₹60) → ₹150 a litre.
	e.must(201, f.owner, "POST", S+"/production", map[string]any{"ingredientId": gravy.ID, "quantity": 3}, &made)
	if made.Cost != 39000+6000 || e.stockOf(f.owner, f.sid, gravy.ID) != 3 || e.stockOf(f.owner, f.sid, f.chicken) != 3 ||
		e.stockOf(f.owner, f.sid, f.rice) != 0.25 {
		t.Fatalf("production = %+v", made)
	}
	e.must(200, f.owner, "GET", B+"/ingredients", nil, &ings)
	for _, g := range ings {
		if g.ID == gravy.ID && g.Cost != 15000 {
			t.Fatalf("gravy cost = %d", g.Cost)
		}
	}

	// Wastage: spoiled gravy and a dropped biryani (its recipe written off).
	if got := e.do(f.owner, "POST", S+"/wastage", map[string]any{"ingredientId": gravy.ID, "quantity": 0.5, "reason": "bad"}, nil); got != 422 {
		t.Fatalf("unknown reason: %d", got)
	}
	e.must(201, f.owner, "POST", S+"/wastage", map[string]any{"ingredientId": gravy.ID, "quantity": 0.5, "reason": "spoiled"}, nil)
	e.must(201, f.owner, "POST", S+"/wastage", map[string]any{"itemId": f.biryani, "quantity": 1, "reason": "dropped", "note": "tray"}, nil)
	var waste struct {
		Cost     int64
		ByReason []struct {
			Key  string
			Cost int64
		}
		Entries []struct{ Name string }
	}
	if got := e.do(f.waiter, "GET", S+"/reports/wastage", nil, nil); got != 403 {
		t.Fatalf("waiter wastage report: %d", got)
	}
	e.must(200, f.owner, "GET", S+"/reports/wastage", nil, &waste)
	// Gravy 0.5 l × ₹150 = ₹75; biryani: rice 0.2 kg × ₹80 + chicken 0.25 kg × ₹260 = ₹81.
	if waste.Cost != 7500+8100 || len(waste.ByReason) != 2 || len(waste.Entries) != 2 {
		t.Fatalf("wastage = %+v", waste)
	}

	// Day-end count: 2.4 l of gravy found where 2.5 l were expected.
	var count struct {
		ID           string
		VarianceCost int64
		Lines        []struct {
			Expected, Counted, Variance float64
		}
	}
	e.must(201, f.owner, "POST", S+"/stock-counts", map[string]any{"note": "close", "lines": []map[string]any{{"ingredientId": gravy.ID, "counted": 2.4}}}, &count)
	if count.VarianceCost != -1500 || count.Lines[0].Expected != 2.5 || count.Lines[0].Variance != -0.1 || e.stockOf(f.owner, f.sid, gravy.ID) != 2.4 {
		t.Fatalf("count = %+v", count)
	}
	var counts []struct{ ID string }
	e.must(200, f.owner, "GET", S+"/stock-counts", nil, &counts)
	if len(counts) != 1 {
		t.Fatalf("counts = %+v", counts)
	}
	var audit []struct{ Action string }
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/audit?action=restaurant.", nil, &audit)
	if len(audit) != 3 || audit[0].Action != "restaurant.stock_count" {
		t.Fatalf("audit = %+v", audit)
	}
}
