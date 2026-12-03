package apitest

import (
	"testing"
	"time"
)

type chainMenuItem struct {
	ID       string
	Variants []struct {
		ID    string
		Price int64
	}
	Outlet struct {
		Price         int64
		PriceOverride *int64
		ZonePrice     *int64
		Enabled       bool
		PriceLocked   bool
		SwitchLocked  bool
	}
}

func (e *env) chainItem(u user, sid, id string) chainMenuItem {
	e.t.Helper()
	var menu []chainMenuItem
	e.must(200, u, "GET", "/stores/"+sid+"/restaurant/menu", nil, &menu)
	for _, it := range menu {
		if it.ID == id {
			return it
		}
	}
	e.t.Fatalf("item %s not on the menu", id)
	return chainMenuItem{}
}

// Restaurant chain controls: head office locks outlet prices and the on/off switch, and prices outlets by zone.
func TestRestaurantChainControls(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	op, manager := newUser("op"), newUser("manager")
	B, S := "/businesses/"+f.bid+"/restaurant", "/stores/"+f.sid+"/restaurant"
	e.must(200, op, "PUT", "/platform/businesses/"+f.bid+"/plan", map[string]any{"plan": "pro"}, nil)
	var fort storeResp
	e.must(201, f.owner, "POST", "/businesses/"+f.bid+"/stores", map[string]any{"name": "Fort", "code": "FORT", "timezone": "Asia/Kolkata"}, &fort)
	e.must(200, manager, "GET", "/me", nil, nil)
	e.must(201, f.owner, "POST", "/stores/"+f.sid+"/members", map[string]any{"email": manager.email, "role": "manager"}, nil)
	var er errResp

	// By default outlets set their own prices and switch dishes.
	var pol struct{ OutletPrices, OutletSwitch bool }
	e.must(200, f.owner, "GET", B+"/chain", nil, &pol)
	if !pol.OutletPrices || !pol.OutletSwitch {
		t.Fatalf("default policy = %+v", pol)
	}
	e.must(200, manager, "PUT", S+"/menu/"+f.biryani, map[string]any{"enabled": true, "priceOverride": 26000}, nil)
	if got := e.do(manager, "PUT", B+"/chain", map[string]any{"outletPrices": false, "outletSwitch": true}, nil); got != 403 && got != 404 {
		t.Fatalf("outlet manager changes the chain rules: %d", got)
	}

	// Head office locks prices: the manager may still switch the dish off for a stock-out, not change its price.
	e.must(200, f.owner, "PUT", B+"/chain", map[string]any{"outletPrices": false, "outletSwitch": true}, &pol)
	if got := e.do(manager, "PUT", S+"/menu/"+f.biryani, map[string]any{"enabled": true, "priceOverride": 27000}, &er); got != 422 || er.Field != "priceOverride" {
		t.Fatalf("locked price: %d %+v", got, er)
	}
	if it := e.chainItem(manager, f.sid, f.biryani); !it.Outlet.PriceLocked || it.Outlet.SwitchLocked {
		t.Fatalf("manager's locks = %+v", it.Outlet)
	}
	if it := e.chainItem(f.owner, f.sid, f.biryani); it.Outlet.PriceLocked {
		t.Fatalf("head office is not bound: %+v", it.Outlet)
	}
	e.must(200, manager, "PUT", S+"/menu/"+f.biryani, map[string]any{"enabled": false, "priceOverride": 26000}, nil)
	e.must(200, f.owner, "PUT", S+"/menu/"+f.biryani, map[string]any{"enabled": false, "priceOverride": nil}, nil)

	// Switch locked too.
	e.must(200, f.owner, "PUT", B+"/chain", map[string]any{"outletPrices": false, "outletSwitch": false}, nil)
	if got := e.do(manager, "PUT", S+"/menu/"+f.biryani, map[string]any{"enabled": true, "priceOverride": nil}, &er); got != 422 || er.Field != "enabled" {
		t.Fatalf("locked switch: %d %+v", got, er)
	}
	e.must(200, f.owner, "PUT", S+"/menu/"+f.biryani, map[string]any{"enabled": true, "priceOverride": nil}, nil)

	// Price zones: MG Road is in "Airport"; Fort stays on the menu price.
	zone := map[string]any{"name": "Airport", "storeIds": []string{f.sid}, "prices": []map[string]any{{"itemId": f.biryani, "price": 30000}}}
	if got := e.do(manager, "POST", B+"/price-zones", zone, nil); got != 403 && got != 404 {
		t.Fatalf("manager adds a zone: %d", got)
	}
	if got := e.do(f.owner, "POST", B+"/price-zones", map[string]any{"name": "X", "prices": []map[string]any{{"itemId": f.bid, "price": 1}}}, &er); got != 422 || er.Field != "prices" {
		t.Fatalf("unknown dish: %d %+v", got, er)
	}
	var z struct {
		ID       string
		StoreIDs []string
		Prices   []struct {
			ItemID, Name string
			Price        int64
		}
	}
	e.must(201, f.owner, "POST", B+"/price-zones", zone, &z)
	if len(z.StoreIDs) != 1 || len(z.Prices) != 1 || z.Prices[0].Name != "Chicken biryani" {
		t.Fatalf("zone = %+v", z)
	}
	if got := e.do(f.owner, "POST", B+"/price-zones", zone, nil); got != 409 {
		t.Fatalf("duplicate zone name: %d", got)
	}
	it := e.chainItem(manager, f.sid, f.biryani)
	if it.Outlet.Price != 30000 || it.Outlet.ZonePrice == nil || *it.Outlet.ZonePrice != 30000 {
		t.Fatalf("zone price at MG Road = %+v", it.Outlet)
	}
	if it := e.chainItem(f.owner, fort.ID, f.biryani); it.Outlet.Price != 25000 || it.Outlet.ZonePrice != nil {
		t.Fatalf("Fort = %+v", it.Outlet)
	}
	// A dish sold by variant is zoned per variant: Half costs more at the airport, Full stays on the menu price.
	var thali struct {
		ID       string
		Variants []struct{ ID string }
	}
	e.must(201, f.owner, "POST", B+"/items", map[string]any{"name": "Thali", "price": 20000,
		"variants": []map[string]any{{"name": "Half", "price": 12000, "recipeScale": 0.5}, {"name": "Full", "price": 20000}}}, &thali)
	half, full := thali.Variants[0].ID, thali.Variants[1].ID
	zone["prices"] = []map[string]any{{"itemId": f.biryani, "price": 30000}, {"itemId": f.biryani, "variantId": half, "price": 1}}
	if got := e.do(f.owner, "PUT", B+"/price-zones/"+z.ID, zone, &er); got != 422 || er.Field != "prices" {
		t.Fatalf("another dish's variant: %d %+v", got, er)
	}
	zone["prices"] = []map[string]any{{"itemId": f.biryani, "price": 30000}, {"itemId": thali.ID, "variantId": half, "price": 15000}}
	var zv struct {
		Prices []struct {
			ItemID, VariantID, Name string
			Price                   int64
		}
	}
	e.must(200, f.owner, "PUT", B+"/price-zones/"+z.ID, zone, &zv)
	if len(zv.Prices) != 2 || zv.Prices[1].VariantID != half || zv.Prices[1].Name != "Thali (Half)" || zv.Prices[1].Price != 15000 {
		t.Fatalf("zone with a variant = %+v", zv)
	}
	if it := e.chainItem(manager, f.sid, thali.ID); it.Variants[0].Price != 15000 || it.Variants[1].Price != 20000 {
		t.Fatalf("variants at MG Road = %+v", it.Variants)
	}
	if it := e.chainItem(f.owner, fort.ID, thali.ID); it.Variants[0].Price != 12000 {
		t.Fatalf("variants at Fort = %+v", it.Variants)
	}
	var ov rOrder
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway",
		"lines": []map[string]any{{"itemId": thali.ID, "variantId": half, "quantity": 1}, {"itemId": thali.ID, "variantId": full, "quantity": 1}}}, &ov)
	if ov.Subtotal != 35000 {
		t.Fatalf("order at the variant's zone price = %+v", ov)
	}

	// The till charges the zone price; an outlet override (set by head office) still wins.
	var o rOrder
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway", "lines": []map[string]any{{"itemId": f.biryani, "quantity": 1}}}, &o)
	if o.Subtotal != 30000 {
		t.Fatalf("order at the zone price = %+v", o)
	}
	e.must(200, f.owner, "PUT", S+"/menu/"+f.biryani, map[string]any{"enabled": true, "priceOverride": 28000}, nil)
	if it := e.chainItem(manager, f.sid, f.biryani); it.Outlet.Price != 28000 {
		t.Fatalf("override over the zone = %+v", it.Outlet)
	}
	e.must(200, f.owner, "PUT", S+"/menu/"+f.biryani, map[string]any{"enabled": true, "priceOverride": nil}, nil)

	// Moving Fort into the zone, and MG Road out of it; deleting the zone puts everyone back on the menu price.
	zone["storeIds"] = []string{fort.ID}
	e.must(200, f.owner, "PUT", B+"/price-zones/"+z.ID, zone, &z)
	if it := e.chainItem(f.owner, f.sid, f.biryani); it.Outlet.Price != 25000 {
		t.Fatalf("MG Road left the zone = %+v", it.Outlet)
	}
	if it := e.chainItem(f.owner, fort.ID, f.biryani); it.Outlet.Price != 30000 {
		t.Fatalf("Fort joined the zone = %+v", it.Outlet)
	}
	var zones []struct{ ID string }
	e.must(200, f.owner, "GET", B+"/price-zones", nil, &zones)
	if len(zones) != 1 {
		t.Fatalf("zones = %+v", zones)
	}
	e.must(204, f.owner, "DELETE", B+"/price-zones/"+z.ID, nil, nil)
	if it := e.chainItem(f.owner, fort.ID, f.biryani); it.Outlet.Price != 25000 {
		t.Fatalf("zone deleted = %+v", it.Outlet)
	}
}

type outletRow struct {
	StoreID                   string
	Name                      string
	Invoices, CreditNotes     int
	Gross, Returns, Net, Cost int64
	ShareBps                  int
}

// Retail chain controls: store prices locked, zone prices, store-run promotions; and the per-outlet report.
func TestRetailChainControlsAndOutletReport(t *testing.T) {
	e := setup(t)
	owner, manager, cashier, op := newUser("owner"), newUser("manager"), newUser("cashier"), newUser("op")
	bid, sid := e.newBusiness(owner, true)
	e.must(200, op, "PUT", "/platform/businesses/"+bid+"/plan", map[string]any{"plan": "pro"}, nil)
	var north storeResp
	e.must(201, owner, "POST", "/businesses/"+bid+"/stores", map[string]any{"name": "North", "code": "NORTH", "timezone": "Asia/Kolkata"}, &north)
	for role, u := range map[string]user{"manager": manager, "cashier": cashier} {
		e.must(200, u, "GET", "/me", nil, nil)
		e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": u.email, "role": role}, nil)
	}
	e.must(201, owner, "POST", "/stores/"+north.ID+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	soap := e.product(owner, bid, map[string]any{"name": "Soap", "price": 4000})
	R, inv := "/businesses/"+bid+"/retail", "/stores/"+sid+"/retail/inventory/"+soap.ID
	var er errResp

	// Stores set their own prices until head office locks them.
	e.must(200, manager, "PUT", inv, map[string]any{"priceOverride": 4500, "reorderLevel": 0}, nil)
	if got := e.do(manager, "PUT", R+"/chain", map[string]any{"storePrices": false}, nil); got != 403 && got != 404 {
		t.Fatalf("manager changes the chain rules: %d", got)
	}
	e.must(200, owner, "PUT", R+"/chain", map[string]any{"storePrices": false, "storePromotions": false}, nil)
	if got := e.do(manager, "PUT", inv, map[string]any{"priceOverride": 4600, "reorderLevel": 0}, &er); got != 422 || er.Field != "priceOverride" {
		t.Fatalf("locked store price: %d %+v", got, er)
	}
	e.must(200, manager, "PUT", inv, map[string]any{"priceOverride": 4500, "reorderLevel": 5}, nil) // reorder level is still theirs
	e.must(200, owner, "PUT", inv, map[string]any{"priceOverride": 4600, "reorderLevel": 5}, nil)
	var sc struct {
		StorePrices, HeadOffice, PricesLocked, PromotionsLocked bool
		ZoneName                                                string
	}
	e.must(200, manager, "GET", "/stores/"+sid+"/retail/chain", nil, &sc)
	if sc.StorePrices || sc.HeadOffice || !sc.PricesLocked || !sc.PromotionsLocked {
		t.Fatalf("manager's store chain = %+v", sc)
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/chain", nil, &sc)
	if !sc.HeadOffice || sc.PricesLocked {
		t.Fatalf("owner's store chain = %+v", sc)
	}

	// Price zone for North: the till there sells at the zone price; Main keeps its store price.
	var z struct{ ID string }
	e.must(201, owner, "POST", R+"/price-zones", map[string]any{"name": "Metro", "storeIds": []string{north.ID},
		"prices": []map[string]any{{"productId": soap.ID, "price": 5000}}}, &z)
	e.must(200, cashier, "GET", "/stores/"+north.ID+"/retail/chain", nil, &sc)
	if sc.ZoneName != "Metro" {
		t.Fatalf("north chain = %+v", sc)
	}
	var cat struct {
		Items []struct {
			ID         string
			StorePrice int64
		}
	}
	e.must(200, cashier, "GET", "/stores/"+north.ID+"/retail/catalog", nil, &cat)
	if len(cat.Items) != 1 || cat.Items[0].StorePrice != 5000 {
		t.Fatalf("north catalog = %+v", cat)
	}
	var s retailSale
	e.must(201, cashier, "POST", "/stores/"+north.ID+"/retail/sales", cashSale([]map[string]any{{"productId": soap.ID, "quantity": 2}}, 10000), &s)
	if s.Lines[0].UnitPrice != 5000 || s.Total != 10000 {
		t.Fatalf("north sale = %+v", s)
	}

	// Store promotions: off by default; once allowed, Main's manager runs one that only Main applies.
	promo := map[string]any{"name": "Main soap 10%", "kind": "discount", "active": true, "params": map[string]any{"percentBps": 1000},
		"productIds": []string{soap.ID}}
	if got := e.do(manager, "POST", "/stores/"+sid+"/retail/promotions", promo, nil); got != 403 {
		t.Fatalf("store promotions locked: %d", got)
	}
	e.must(200, owner, "PUT", R+"/chain", map[string]any{"storePrices": false, "storePromotions": true}, nil)
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/promotions", promo, nil); got != 403 {
		t.Fatalf("cashier runs a promotion: %d", got)
	}
	var p struct {
		ID      string
		StoreID *string
	}
	e.must(201, manager, "POST", "/stores/"+sid+"/retail/promotions", promo, &p)
	if p.StoreID == nil || *p.StoreID != sid {
		t.Fatalf("store promotion = %+v", p)
	}
	var hq struct{ ID string }
	e.must(201, owner, "POST", R+"/promotions", map[string]any{"name": "HQ", "kind": "discount", "active": false,
		"params": map[string]any{"amount": 100}}, &hq)
	if got := e.do(manager, "PUT", "/stores/"+sid+"/retail/promotions/"+hq.ID, promo, nil); got != 404 {
		t.Fatalf("manager edits head office's promotion: %d", got)
	}
	if got := e.do(manager, "POST", "/stores/"+north.ID+"/retail/promotions", promo, nil); got != 404 && got != 403 {
		t.Fatalf("manager runs North's promotions: %d", got)
	}
	var list []struct{ ID string }
	e.must(200, manager, "GET", "/stores/"+sid+"/retail/promotions", nil, &list)
	if len(list) != 2 {
		t.Fatalf("main's promotions = %+v", list)
	}
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": soap.ID, "quantity": 1}}, 4140), &s)
	if s.PromoDiscount != 460 || s.Total != 4140 {
		t.Fatalf("main sale with its promotion = %+v", s)
	}
	e.must(201, cashier, "POST", "/stores/"+north.ID+"/retail/sales", cashSale([]map[string]any{{"productId": soap.ID, "quantity": 1}}, 5000), &s)
	if s.PromoDiscount != 0 {
		t.Fatalf("north sale has main's promotion = %+v", s)
	}
	e.must(204, manager, "DELETE", "/stores/"+sid+"/retail/promotions/"+p.ID, nil, nil)

	// Head office compares the stores.
	day := time.Now().In(mustLoc("Asia/Kolkata")).Format("2006-01-02")
	var rep struct {
		Outlets []outletRow
		Total   outletRow
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/reports/outlets?from="+day+"&to="+day, nil, &rep)
	if len(rep.Outlets) != 2 || rep.Outlets[0].StoreID != north.ID || rep.Outlets[0].Invoices != 2 || rep.Outlets[0].Net != 15000 ||
		rep.Outlets[1].Net != 4140 || rep.Total.Net != 19140 || rep.Total.Invoices != 3 || rep.Outlets[0].ShareBps+rep.Outlets[1].ShareBps > 10000 {
		t.Fatalf("outlets = %+v", rep)
	}
	if got := e.do(manager, "GET", "/businesses/"+bid+"/reports/outlets", nil, nil); got != 403 && got != 404 {
		t.Fatalf("store manager sees the head-office comparison: %d", got)
	}
}

func mustLoc(name string) *time.Location {
	l, err := time.LoadLocation(name)
	if err != nil {
		panic(err)
	}
	return l
}
