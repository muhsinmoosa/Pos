package apitest

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// Restaurant Phase 3: menu options (variants, add-ons, combos), menus by time and channel, courses, offline-safe
// retries, split checks and merging.

type rLine struct {
	ID        string
	Name      string
	UnitPrice int64
	Quantity  float64
	Course    int
	Seat      int
	Guest     bool
	Accepted  bool
	Voided    bool
	KotID     *string
	Modifiers []struct{ Name string }
	Parts     []struct{ Name string }
}

type rCheck struct {
	ID       string
	Number   int64
	Status   string
	Total    int64
	ParentID *string
	Checks   []struct{ ID string }
	Lines    []rLine
	Kots     []struct{ ID, Station string }
}

func TestRestaurantMenuOptions(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	B, S := "/businesses/"+f.bid+"/restaurant", "/stores/"+f.sid+"/restaurant"
	var er errResp

	// Mutton biryani: half (half the recipe) or full, with up to two extras.
	dish := map[string]any{"name": "Mutton biryani", "price": 30000, "recipe": []map[string]any{{"ingredientId": f.chicken, "quantity": 0.25}},
		"variants": []map[string]any{{"name": "Half", "price": 18000, "recipeScale": 0.5}, {"name": "Full", "price": 30000}},
		"addonGroups": []map[string]any{{"name": "Extras", "minSelect": 0, "maxSelect": 2,
			"addons": []map[string]any{{"name": "Raita", "price": 3000}, {"name": "Boiled egg", "price": 2000}, {"name": "Salan", "price": 1000}}}}}
	var it struct {
		ID       string
		Variants []struct {
			ID, Name    string
			RecipeScale float64
		}
		AddonGroups []struct {
			ID     string
			Addons []struct{ ID, Name string }
		}
	}
	e.must(201, f.owner, "POST", B+"/items", dish, &it)
	if len(it.Variants) != 2 || it.Variants[0].RecipeScale != 0.5 || len(it.AddonGroups[0].Addons) != 3 {
		t.Fatalf("dish = %+v", it)
	}
	// Saving with the IDs keeps them.
	dish["variants"] = []map[string]any{{"id": it.Variants[0].ID, "name": "Half", "price": 18000, "recipeScale": 0.5},
		{"id": it.Variants[1].ID, "name": "Full", "price": 30000}}
	var again struct {
		Variants    []struct{ ID string }
		AddonGroups []struct {
			ID     string
			Addons []struct{ ID, Name string }
		}
	}
	e.must(200, f.owner, "PUT", B+"/items/"+it.ID, dish, &again)
	if again.Variants[0].ID != it.Variants[0].ID {
		t.Fatalf("variant IDs changed: %+v", again)
	}
	half, extras := it.Variants[0].ID, again.AddonGroups[0].Addons
	order := func(lines ...map[string]any) (int, rCheck) {
		var o rCheck
		var raw json.RawMessage
		got := e.do(f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway", "lines": lines}, &raw)
		er = errResp{}
		if got == 201 {
			_ = json.Unmarshal(raw, &o)
		} else {
			_ = json.Unmarshal(raw, &er)
		}
		return got, o
	}
	if got, _ := order(map[string]any{"itemId": it.ID, "quantity": 1}); got != 422 || er.Field != "lines[0].variantId" {
		t.Fatalf("no variant: %d %+v", got, er)
	}
	if got, _ := order(map[string]any{"itemId": it.ID, "variantId": half, "quantity": 1,
		"addons": []string{extras[0].ID, extras[1].ID, extras[2].ID}}); got != 422 || er.Field != "lines[0].addons" {
		t.Fatalf("three extras: %d %+v", got, er)
	}
	var o rCheck
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway", "lines": []map[string]any{{"itemId": it.ID, "variantId": half,
		"quantity": 2, "addons": []string{extras[0].ID, extras[1].ID}}}}, &o)
	if o.Lines[0].Name != "Mutton biryani (Half)" || o.Lines[0].UnitPrice != 23000 || len(o.Lines[0].Modifiers) != 2 || o.Total != 46000 {
		t.Fatalf("half with extras = %+v", o)
	}
	// Two half portions use half the recipe twice: 0.25 kg of the 0.5 kg chicken.
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", nil, nil)
	if got := e.stockOf(f.owner, f.sid, f.chicken); got != 0.25 {
		t.Fatalf("chicken after two halves = %v", got)
	}
	var kots []struct {
		Lines []struct {
			Name      string
			Modifiers []struct{ Name string }
			Parts     []struct{ Name string }
		}
	}
	e.must(200, f.chef, "GET", S+"/kots", nil, &kots)
	if len(kots) != 1 || len(kots[0].Lines[0].Modifiers) != 2 {
		t.Fatalf("kot = %+v", kots)
	}

	// A combo: fries and a cola at one price; the ticket lists both and the cola leaves stock.
	if got := e.do(f.owner, "POST", B+"/items", map[string]any{"name": "Bad combo", "price": 100, "kind": "combo",
		"comboParts": []map[string]any{{"itemId": f.fries, "quantity": 1}}}, nil); got != 422 {
		t.Fatalf("one-part combo: %d", got)
	}
	var combo struct{ ID string }
	e.must(201, f.owner, "POST", B+"/items", map[string]any{"name": "Snack combo", "price": 14000, "kind": "combo",
		"comboParts": []map[string]any{{"itemId": f.fries, "quantity": 1}, {"itemId": f.colaItem, "quantity": 1}}}, &combo)
	if c := e.menuItem(f.waiter, f.sid, combo.ID); !c.Outlet.Available || *c.Outlet.PortionsLeft != 10 {
		t.Fatalf("combo on the menu = %+v", c.Outlet)
	}
	_, o = order(map[string]any{"itemId": combo.ID, "quantity": 2})
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", nil, nil)
	e.must(200, f.chef, "GET", S+"/kots", nil, &kots)
	if o.Total != 28000 || len(kots) != 2 || len(kots[1].Lines[0].Parts) != 2 || e.stockOf(f.owner, f.sid, f.cola) != 8 {
		t.Fatalf("combo = %+v kots %+v cola %v", o, kots, e.stockOf(f.owner, f.sid, f.cola))
	}

	// Menus by channel and time: fries only for dine-in; a breakfast category served at another hour.
	e.must(200, f.owner, "PUT", B+"/items/"+f.fries, map[string]any{"name": "French fries", "price": 12000, "channels": []string{"dine_in"}}, nil)
	if got, _ := order(map[string]any{"itemId": f.fries, "quantity": 1}); got != 422 || !strings.Contains(er.Field, "itemId") {
		t.Fatalf("fries on takeaway: %d %+v", got, er)
	}
	tz, _ := time.LoadLocation("Asia/Kolkata")
	now := time.Now().In(tz)
	from, to := now.Add(2*time.Hour).Format("15:04"), now.Add(3*time.Hour).Format("15:04")
	var cat struct{ ID string }
	e.must(201, f.owner, "POST", B+"/categories", map[string]any{"name": "Breakfast", "availableFrom": from, "availableTo": to}, &cat)
	var idli struct{ ID string }
	e.must(201, f.owner, "POST", B+"/items", map[string]any{"name": "Idli", "price": 6000, "categoryId": cat.ID}, &idli)
	if m := e.menuItem(f.waiter, f.sid, idli.ID); m.Outlet.Available {
		t.Fatalf("idli outside breakfast = %+v", m.Outlet)
	}
	if got, _ := order(map[string]any{"itemId": idli.ID, "quantity": 1}); got != 422 {
		t.Fatalf("idli outside breakfast: %d", got)
	}
	if got := e.do(f.owner, "POST", B+"/categories", map[string]any{"name": "Bad", "availableFrom": "07:00"}, nil); got != 422 {
		t.Fatalf("half a window: %d", got)
	}

	// The online menu carries variants and add-ons, and leaves out dishes not sold online.
	e.must(200, f.owner, "PUT", S+"/online/connections/sandbox", map[string]any{"platforms": []string{"swiggy"}}, nil)
	for _, id := range []string{it.ID, f.colaItem} {
		e.must(200, f.owner, "PUT", S+"/online/items/"+id, map[string]any{"listed": true}, nil)
	}
	e.must(200, f.owner, "PUT", B+"/items/"+f.colaItem, map[string]any{"name": "Cola", "price": 4000, "station": "bar",
		"channels": []string{"dine_in", "takeaway"}}, nil)
	e.must(202, f.owner, "POST", S+"/online/connections/sandbox/menu-sync", nil, nil)
	e.runOnlineJobs()
	menus := sandboxCalls("menu")
	last := menus[len(menus)-1].Menu.Items
	if len(last) != 1 || len(last[0].Variants) != 2 || len(last[0].AddonGroups) != 1 || len(last[0].AddonGroups[0].Options) != 3 {
		t.Fatalf("online menu = %+v", last)
	}
}

func TestRestaurantCoursesSplitMerge(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	S := "/stores/" + f.sid + "/restaurant"

	// Starters (course 1) for seat 1, mains (course 2) for seat 2; lines carry client IDs.
	l1, l2, l3 := "1a2b3c4d-0000-4000-8000-000000000001", "1a2b3c4d-0000-4000-8000-000000000002", "1a2b3c4d-0000-4000-8000-000000000003"
	var o rCheck
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"id": "9f9f9f9f-0000-4000-8000-000000000001", "type": "dine_in", "tableId": f.t1, "covers": 2,
		"lines": []map[string]any{{"id": l1, "itemId": f.fries, "quantity": 1, "course": 1, "seat": 1},
			{"id": l2, "itemId": f.colaItem, "quantity": 1, "course": 1, "seat": 1}}}, &o)
	// The second batch is sent twice (the first answer was lost): added once.
	batch := map[string]any{"lines": []map[string]any{{"id": l3, "itemId": f.biryani, "quantity": 1, "course": 2, "seat": 2}}}
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/lines", batch, nil)
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/lines", batch, &o)
	if len(o.Lines) != 3 {
		t.Fatalf("lines = %+v", o.Lines)
	}
	fire1 := map[string]any{"course": 1, "requestId": "5e5e5e5e-0000-4000-8000-000000000001"}
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", fire1, &o)
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", fire1, &o) // replayed from the offline queue
	if len(o.Kots) != 2 || o.Lines[2].KotID != nil {
		t.Fatalf("course 1 = %+v", o.Kots)
	}
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/bill", nil, nil); got != 422 {
		t.Fatalf("bill with mains held: %d", got)
	}
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", map[string]any{"course": 2}, &o)
	var kots []struct{ Course int }
	e.must(200, f.chef, "GET", S+"/kots", nil, &kots)
	if len(o.Kots) != 3 || len(kots) != 3 || kots[2].Course != 2 {
		t.Fatalf("course 2 = %+v %+v", o.Kots, kots)
	}

	// Split by seat: seat 2's biryani becomes its own check with its own number and invoice.
	var checks []rCheck
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/split", map[string]any{"mode": "seat"}, &checks)
	if len(checks) != 2 || len(checks[0].Lines) != 2 || len(checks[1].Lines) != 1 || checks[1].ParentID == nil ||
		*checks[1].ParentID != o.ID || len(checks[0].Checks) != 1 || checks[0].Total != 16000 || checks[1].Total != 25000 {
		t.Fatalf("split by seat = %+v", checks)
	}
	var b1, b2 rBill
	e.must(200, f.waiter, "POST", S+"/orders/"+checks[0].ID+"/bill", nil, &b1)
	e.must(200, f.waiter, "POST", S+"/orders/"+checks[1].ID+"/bill", nil, &b2)
	if b1.InvoiceNo == b2.InvoiceNo || b1.InvoiceNo == "" {
		t.Fatalf("invoices %q %q", b1.InvoiceNo, b2.InvoiceNo)
	}
	e.must(201, f.biller, "POST", S+"/orders/"+checks[1].ID+"/payments", map[string]any{"method": "upi", "amount": 25000}, nil)
	e.must(201, f.biller, "POST", S+"/orders/"+checks[0].ID+"/payments", map[string]any{"method": "cash", "amount": 16000}, nil)

	// Equal split: three people share 3 fries and a cola.
	var t2 rCheck
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "dine_in", "tableId": f.t2,
		"lines": []map[string]any{{"itemId": f.fries, "quantity": 3}, {"itemId": f.colaItem, "quantity": 3}}}, &t2)
	e.must(200, f.waiter, "POST", S+"/orders/"+t2.ID+"/split", map[string]any{"mode": "equal", "parts": 3}, &checks)
	if len(checks) != 3 || checks[0].Total != 16000 || checks[1].Total != 16000 || checks[2].Total != 16000 || checks[2].Lines[0].Quantity != 1 {
		t.Fatalf("equal split = %+v", checks)
	}

	// Merge: T1's new order joins T2's (open); T1 is free again.
	var t1 rCheck
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "dine_in", "tableId": f.t1, "covers": 2,
		"lines": []map[string]any{{"itemId": f.fries, "quantity": 1}}}, &t1)
	e.must(200, f.waiter, "POST", S+"/orders/"+t2.ID+"/merge", map[string]any{"orderId": t1.ID}, &t2)
	if len(t2.Lines) != 3 || t2.Total != 16000+12000 {
		t.Fatalf("merged = %+v", t2)
	}
	e.must(200, f.waiter, "GET", S+"/orders/"+t1.ID, nil, &t1)
	var floor []struct {
		Table struct{ Name string }
		Order *struct {
			ID     string
			Checks int
		}
	}
	e.must(200, f.waiter, "GET", S+"/floor", nil, &floor)
	tables := map[string]*struct {
		ID     string
		Checks int
	}{}
	for _, ft := range floor {
		tables[ft.Table.Name] = ft.Order
	}
	if t1.Status != "cancelled" || tables["T1"] != nil || tables["T2"] == nil || tables["T2"].Checks != 2 {
		t.Fatalf("after merge: %s floor %+v", t1.Status, floor)
	}
	// Split by items: the merged fries go on a check of their own.
	e.must(200, f.waiter, "POST", S+"/orders/"+t2.ID+"/split", map[string]any{"mode": "items", "checks": [][]string{{t2.Lines[2].ID}}}, &checks)
	if len(checks) != 2 || checks[1].Total != 12000 {
		t.Fatalf("split by items = %+v", checks)
	}
	if got := e.do(f.waiter, "POST", S+"/orders/"+t2.ID+"/split", map[string]any{"mode": "items",
		"checks": [][]string{{checks[0].Lines[0].ID, checks[0].Lines[1].ID}}}, nil); got != 422 {
		t.Fatalf("moving every item: %d", got)
	}
}
