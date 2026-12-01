package apitest

import (
	"context"
	"fmt"
	"testing"

	"github.com/muhsinmoosa/pos/api/internal/modules/restaurant"
	"github.com/muhsinmoosa/pos/api/internal/modules/restaurant/online"
)

type rOrder struct {
	ID       string
	Number   int64
	Type     string
	Channel  string
	Status   string
	Table    *struct{ ID, Name string }
	Subtotal int64
	Discount int64
	Tax      int64
	Total    int64
	Paid     int64
	Change   int64
	Balance  int64
	Lines    []struct {
		ID       string
		ItemID   *string
		Name     string
		Station  string
		Quantity float64
		KotID    *string
		Voided   bool
	}
	Kots   []struct{ ID, Station, Status string }
	Online *struct {
		Platform, ExternalID, PlatformOrderID, Status string
		Rider                                         struct{ Status, Name string }
	}
}

type rItem struct {
	ID     string
	Name   string
	Outlet *struct {
		Price        int64
		Enabled      bool
		PortionsLeft *int64
		Available    bool
	}
}

type restaurantFixture struct {
	bid, sid                    string
	rice, chicken, cola         string // ingredients
	biryani, colaItem, fries    string // menu items
	t1, t2                      string // tables
	owner, waiter, chef, biller user
}

// newRestaurant: a restaurant-only business (prices include GST) with one outlet, three dishes, stock and tables.
func (e *env) newRestaurant() restaurantFixture {
	e.t.Helper()
	f := restaurantFixture{owner: newUser("owner"), waiter: newUser("waiter"), chef: newUser("chef"), biller: newUser("biller")}
	var b bizResp
	e.must(201, f.owner, "POST", "/businesses", map[string]any{"name": "Paragon Hotel", "storeName": "MG Road", "timezone": "Asia/Kolkata",
		"modules": []string{"restaurant"}}, &b)
	f.bid = b.ID
	var stores []storeResp
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/stores", nil, &stores)
	f.sid = stores[0].ID
	B, S := "/businesses/"+f.bid+"/restaurant", "/stores/"+f.sid+"/restaurant"

	ing := func(name, unit string, cost int64) string {
		var g struct{ ID string }
		e.must(201, f.owner, "POST", B+"/ingredients", map[string]any{"name": name, "unit": unit, "cost": cost}, &g)
		return g.ID
	}
	f.rice, f.chicken, f.cola = ing("Basmati rice", "kg", 8000), ing("Chicken", "kg", 24000), ing("Cola 300ml", "each", 2000)
	var cat struct{ ID string }
	e.must(201, f.owner, "POST", B+"/categories", map[string]any{"name": "Mains"}, &cat)
	item := func(body map[string]any) string {
		var it struct{ ID string }
		e.must(201, f.owner, "POST", B+"/items", body, &it)
		return it.ID
	}
	f.biryani = item(map[string]any{"name": "Chicken biryani", "shortCode": "CB", "price": 25000, "foodType": "non_veg", "categoryId": cat.ID,
		"recipe": []map[string]any{{"ingredientId": f.rice, "quantity": 0.2}, {"ingredientId": f.chicken, "quantity": 0.25}}})
	f.colaItem = item(map[string]any{"name": "Cola", "price": 4000, "taxRateBps": 1800, "station": "bar",
		"recipe": []map[string]any{{"ingredientId": f.cola, "quantity": 1}}})
	f.fries = item(map[string]any{"name": "French fries", "price": 12000})

	adjust := func(id string, n float64) {
		e.must(200, f.owner, "POST", S+"/stock/adjustments", map[string]any{"ingredientId": id, "change": n, "reason": "purchase"}, nil)
	}
	adjust(f.rice, 1)      // 5 portions
	adjust(f.chicken, 0.5) // 2 portions
	adjust(f.cola, 10)
	var t struct{ ID string }
	e.must(201, f.owner, "POST", S+"/tables", map[string]any{"name": "T1", "area": "AC hall", "seats": 4}, &t)
	f.t1 = t.ID
	e.must(201, f.owner, "POST", S+"/tables", map[string]any{"name": "T2", "seats": 2}, &t)
	f.t2 = t.ID
	for role, u := range map[string]user{"waiter": f.waiter, "kitchen": f.chef, "biller": f.biller} {
		e.must(200, u, "GET", "/me", nil, nil)
		e.must(201, f.owner, "POST", "/stores/"+f.sid+"/members", map[string]any{"email": u.email, "role": role}, nil)
	}
	return f
}

func (e *env) menuItem(u user, sid, id string) rItem {
	e.t.Helper()
	var menu []rItem
	e.must(200, u, "GET", "/stores/"+sid+"/restaurant/menu", nil, &menu)
	for _, it := range menu {
		if it.ID == id {
			return it
		}
	}
	e.t.Fatalf("item %s not on the menu", id)
	return rItem{}
}

func (e *env) stockOf(u user, sid, ingredientID string) float64 {
	e.t.Helper()
	var lines []struct {
		Ingredient struct{ ID string }
		Quantity   float64
	}
	e.must(200, u, "GET", "/stores/"+sid+"/restaurant/stock", nil, &lines)
	for _, l := range lines {
		if l.Ingredient.ID == ingredientID {
			return l.Quantity
		}
	}
	e.t.Fatalf("ingredient %s not in stock", ingredientID)
	return 0
}

func TestRestaurantDineIn(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	S := "/stores/" + f.sid + "/restaurant"

	// Recipe-driven availability: chicken for 2 biryanis; fries have no recipe (not tracked).
	if it := e.menuItem(f.waiter, f.sid, f.biryani); *it.Outlet.PortionsLeft != 2 || !it.Outlet.Available {
		t.Fatalf("biryani = %+v", it.Outlet)
	}
	if it := e.menuItem(f.waiter, f.sid, f.fries); it.Outlet.PortionsLeft != nil || !it.Outlet.Available {
		t.Fatalf("fries = %+v", it.Outlet)
	}

	// The waiter opens table T1; nobody else can open it twice.
	var o rOrder
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "dine_in", "tableId": f.t1, "covers": 3,
		"lines": []map[string]any{{"itemId": f.biryani, "quantity": 2, "note": "less spicy"}, {"itemId": f.colaItem, "quantity": 1}}}, &o)
	if o.Status != "open" || len(o.Lines) != 2 || o.Table.Name != "T1" || o.Total != 54000 {
		t.Fatalf("order = %+v", o)
	}
	if got := e.do(f.waiter, "POST", S+"/orders", map[string]any{"type": "dine_in", "tableId": f.t1}, nil); got != 409 {
		t.Fatalf("second order on T1: %d", got)
	}
	// Send to the kitchen: one ticket per station; the chicken is used up, so biryani is no longer available.
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", nil, &o)
	if len(o.Kots) != 2 || o.Lines[0].KotID == nil {
		t.Fatalf("kots = %+v", o.Kots)
	}
	if got := e.stockOf(f.owner, f.sid, f.chicken); got != 0 {
		t.Fatalf("chicken = %v", got)
	}
	if it := e.menuItem(f.waiter, f.sid, f.biryani); *it.Outlet.PortionsLeft != 0 || it.Outlet.Available {
		t.Fatalf("biryani after KOT = %+v", it.Outlet)
	}
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/kot", nil, nil); got != 422 {
		t.Fatalf("nothing new to send: %d", got)
	}

	// Kitchen display: the chef sees both tickets and moves them; waiters serve, but can't mark ready.
	var kots []struct{ ID, Station, Status string }
	e.must(200, f.chef, "GET", S+"/kots", nil, &kots)
	if len(kots) != 2 {
		t.Fatalf("kitchen display = %+v", kots)
	}
	if got := e.do(f.waiter, "PUT", S+"/kots/"+kots[0].ID+"/status", map[string]any{"status": "ready"}, nil); got != 403 {
		t.Fatalf("waiter marks ready: %d", got)
	}
	for _, k := range kots {
		e.must(200, f.chef, "PUT", S+"/kots/"+k.ID+"/status", map[string]any{"status": "preparing"}, nil)
		e.must(200, f.chef, "PUT", S+"/kots/"+k.ID+"/status", map[string]any{"status": "ready"}, nil)
		e.must(200, f.waiter, "PUT", S+"/kots/"+k.ID+"/status", map[string]any{"status": "served"}, nil)
	}
	if got := e.do(f.chef, "PUT", S+"/kots/"+kots[0].ID+"/status", map[string]any{"status": "preparing"}, nil); got != 409 {
		t.Fatalf("ticket moved back: %d", got)
	}

	// Fries: added and sent; voiding a sent item needs a manager and a reason.
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/lines", map[string]any{"lines": []map[string]any{{"itemId": f.fries, "quantity": 1}}}, &o)
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/bill", nil, nil); got != 422 {
		t.Fatalf("bill with unsent items: %d", got)
	}
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/kot", nil, &o)
	fries := o.Lines[2].ID
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/lines/"+fries+"/void", map[string]any{"reason": "late"}, nil); got != 403 {
		t.Fatalf("waiter voids a sent item: %d", got)
	}
	if got := e.do(f.owner, "POST", S+"/orders/"+o.ID+"/lines/"+fries+"/void", nil, nil); got != 422 {
		t.Fatalf("void without reason: %d", got)
	}
	e.must(200, f.owner, "POST", S+"/orders/"+o.ID+"/lines/"+fries+"/void", map[string]any{"reason": "customer changed mind"}, &o)

	// The bill: 10% off needs the billing counter. Prices include GST; the discount comes off before tax.
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/bill", map[string]any{"discountBps": 1000}, nil); got != 403 {
		t.Fatalf("waiter discount: %d", got)
	}
	e.must(200, f.biller, "POST", S+"/orders/"+o.ID+"/bill", map[string]any{"discountBps": 1000}, &o)
	// biryani 500.00 − 50.00 = 450.00 (5% incl: 21.43); cola 40.00 − 4.00 = 36.00 (18% incl: 5.49)
	if o.Status != "billed" || o.Subtotal != 54000 || o.Discount != 5400 || o.Total != 48600 || o.Tax != 2143+549 {
		t.Fatalf("bill = %+v", o)
	}
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/payments", map[string]any{"method": "cash", "amount": 1000}, nil); got != 403 {
		t.Fatalf("waiter takes payment: %d", got)
	}
	e.must(201, f.biller, "POST", S+"/orders/"+o.ID+"/payments", map[string]any{"method": "card", "amount": 20000}, &o)
	if o.Status != "billed" || o.Balance != 28600 {
		t.Fatalf("part paid = %+v", o)
	}
	if got := e.do(f.biller, "POST", S+"/orders/"+o.ID+"/payments", map[string]any{"method": "upi", "amount": 30000}, nil); got != 422 {
		t.Fatalf("upi overpay: %d", got)
	}
	e.must(201, f.biller, "POST", S+"/orders/"+o.ID+"/payments", map[string]any{"method": "cash", "amount": 30000}, &o)
	if o.Status != "paid" || o.Change != 1400 || o.Balance != 0 {
		t.Fatalf("paid = %+v", o)
	}
	var floor []struct {
		Table struct{ Name string }
		Order *struct{ ID string }
	}
	e.must(200, f.waiter, "GET", S+"/floor", nil, &floor)
	if len(floor) != 2 || floor[0].Order != nil {
		t.Fatalf("floor after payment = %+v", floor)
	}

	// Takeaway cancelled before the kitchen starts: the cola comes back.
	var tk rOrder
	e.must(201, f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway", "customer": map[string]any{"name": "Ravi"},
		"lines": []map[string]any{{"itemId": f.colaItem, "quantity": 2}}}, &tk)
	e.must(200, f.waiter, "POST", S+"/orders/"+tk.ID+"/kot", nil, nil)
	if got := e.stockOf(f.owner, f.sid, f.cola); got != 7 {
		t.Fatalf("cola after takeaway KOT = %v", got)
	}
	if got := e.do(f.waiter, "POST", S+"/orders/"+tk.ID+"/cancel", map[string]any{"reason": "no show"}, nil); got != 403 {
		t.Fatalf("waiter cancels: %d", got)
	}
	e.must(200, f.owner, "POST", S+"/orders/"+tk.ID+"/cancel", map[string]any{"reason": "customer left"}, &tk)
	if tk.Status != "cancelled" || e.stockOf(f.owner, f.sid, f.cola) != 9 {
		t.Fatalf("cancelled = %+v, cola %v", tk, e.stockOf(f.owner, f.sid, f.cola))
	}

	// Switching a dish off for the day.
	e.must(200, f.owner, "PUT", S+"/menu/"+f.fries, map[string]any{"enabled": false}, nil)
	if got := e.do(f.waiter, "POST", S+"/orders", map[string]any{"type": "takeaway",
		"lines": []map[string]any{{"itemId": f.fries, "quantity": 1}}}, nil); got != 422 {
		t.Fatalf("ordering a switched-off dish: %d", got)
	}

	var rep struct {
		Orders, Cancelled              int
		Total, Discount, Tax, FoodCost int64
		Payments                       map[string]int64
		ByChannel                      []struct {
			Channel string
			Orders  int
		}
		TopItems []struct {
			Name     string
			Quantity float64
		}
		Consumption []struct {
			Name     string
			Quantity float64
			Cost     int64
		}
	}
	if got := e.do(f.waiter, "GET", S+"/reports/daily", nil, nil); got != 403 {
		t.Fatalf("waiter report: %d", got)
	}
	e.must(200, f.owner, "GET", S+"/reports/daily", nil, &rep)
	// Used: rice 0.4 kg (₹32), chicken 0.5 kg (₹120), cola 1 (₹20); the cancelled takeaway's colas came back.
	if rep.Orders != 1 || rep.Cancelled != 1 || rep.Total != 48600 || rep.Payments["card"] != 20000 || rep.Payments["cash"] != 28600 ||
		len(rep.ByChannel) != 1 || rep.ByChannel[0].Channel != "dine_in" || rep.TopItems[0].Name != "Chicken biryani" ||
		len(rep.Consumption) != 3 || rep.FoodCost != 3200+12000+2000 {
		t.Fatalf("report = %+v", rep)
	}
}

func TestRestaurantMenuLimit(t *testing.T) {
	e := setup(t)
	owner, op := newUser("owner"), newUser("op")
	var b bizResp
	e.must(201, owner, "POST", "/businesses", map[string]any{"name": "Thattukada", "modules": []string{"restaurant"}}, &b)
	B := "/businesses/" + b.ID + "/restaurant"
	for i := range 100 {
		e.must(201, owner, "POST", B+"/items", map[string]any{"name": fmt.Sprintf("Dish %03d", i), "price": 5000}, nil)
	}
	var er errResp
	if got := e.do(owner, "POST", B+"/items", map[string]any{"name": "One more", "price": 5000}, &er); got != 402 ||
		er.Limit != restaurant.LimitMenuItems || er.Max != 100 {
		t.Fatalf("101st dish: %d %+v", got, er)
	}
	e.must(201, owner, "POST", B+"/items", map[string]any{"name": "Seasonal", "price": 5000, "active": false}, nil)
	e.must(200, op, "PUT", "/platform/businesses/"+b.ID+"/plan", map[string]any{"plan": "pro"}, nil)
	e.must(201, owner, "POST", B+"/items", map[string]any{"name": "One more", "price": 5000}, nil)
}

// worker runs the online channels' due provider calls.
func (e *env) runOnlineJobs() {
	e.t.Helper()
	var svc *online.Service
	for _, m := range e.mods {
		if r, ok := m.(*restaurant.Module); ok {
			svc = r.Online()
		}
	}
	w := online.NewWorker(svc)
	for range 10 {
		n, err := w.RunJobs(context.Background())
		if err != nil {
			e.t.Fatal(err)
		}
		if n == 0 {
			return
		}
	}
}

func sandboxCalls(kind string) []online.SandboxCall {
	var out []online.SandboxCall
	for _, c := range sandbox.Snapshot() {
		if c.Kind == kind {
			out = append(out, c)
		}
	}
	return out
}

func TestRestaurantOnlineOrders(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	S := "/stores/" + f.sid + "/restaurant"
	stranger := newUser("stranger")

	// Connecting: owners and admins only; platforms are checked.
	var er errResp
	if got := e.do(f.waiter, "PUT", S+"/online/connections/sandbox", map[string]any{"platforms": []string{"swiggy"}}, nil); got != 403 {
		t.Fatalf("waiter connects: %d", got)
	}
	if got := e.do(f.owner, "PUT", S+"/online/connections/sandbox", map[string]any{"platforms": []string{"ubereats"}}, &er); got != 422 ||
		er.Field != "platforms" {
		t.Fatalf("bad platform: %d %+v", got, er)
	}
	if got := e.do(f.owner, "PUT", S+"/online/connections/nope", map[string]any{"platforms": []string{"swiggy"}}, nil); got != 404 {
		t.Fatalf("unknown provider: %d", got)
	}
	var conn struct {
		ID, WebhookURL, WebhookToken string
	}
	e.must(200, f.owner, "PUT", S+"/online/connections/sandbox", map[string]any{"platforms": []string{"swiggy", "zomato"}}, &conn)
	if conn.WebhookToken == "" || conn.WebhookURL != "http://api.test/public/restaurant/online/"+conn.ID+"/webhook/"+conn.WebhookToken {
		t.Fatalf("connection = %+v", conn)
	}
	webhook := "/public/restaurant/online/" + conn.ID + "/webhook/" + conn.WebhookToken

	// List biryani and cola online; one push sends both, in stock.
	if got := e.do(f.waiter, "PUT", S+"/online/items/"+f.biryani, map[string]any{"listed": true}, nil); got != 403 {
		t.Fatalf("waiter lists: %d", got)
	}
	e.must(200, f.owner, "PUT", S+"/online/items/"+f.biryani, map[string]any{"listed": true}, nil)
	e.must(200, f.owner, "PUT", S+"/online/items/"+f.colaItem, map[string]any{"listed": true}, nil)
	e.must(202, f.owner, "POST", S+"/online/connections/sandbox/menu-sync", nil, nil)
	e.runOnlineJobs()
	menus := sandboxCalls("menu")
	if len(menus) == 0 || len(menus[len(menus)-1].Menu.Items) != 2 || !menus[len(menus)-1].Menu.Items[0].InStock {
		t.Fatalf("menu pushes = %+v", menus)
	}

	// A Swiggy order arrives. A wrong token is an unknown URL; resending changes nothing.
	order := map[string]any{"Order": map[string]any{
		"ExternalID": "UP-1001", "Platform": "swiggy", "PlatformOrderID": "SW-778", "CustomerName": "Asha",
		"Lines": []map[string]any{
			{"ItemRef": f.biryani, "Name": "Chicken biryani", "Quantity": 2, "UnitPrice": 27500, "Total": 55000},
			{"ItemRef": "not-ours", "Name": "Gulab jamun", "Quantity": 1, "UnitPrice": 6000, "Total": 6000},
		},
		"Subtotal": 61000, "Total": 61000,
	}}
	if got := e.do(user{}, "POST", "/public/restaurant/online/"+conn.ID+"/webhook/wrong", order, nil); got != 404 {
		t.Fatalf("wrong token: %d", got)
	}
	e.must(200, user{}, "POST", webhook, order, nil)
	e.must(200, user{}, "POST", webhook, order, nil)
	var page struct {
		Items []rOrder
		Total int
	}
	e.must(200, f.waiter, "GET", S+"/orders?status=running&type=online", nil, &page)
	if page.Total != 1 {
		t.Fatalf("online orders = %d", page.Total)
	}
	o := page.Items[0]
	if o.Channel != "swiggy" || o.Online.Status != "placed" || o.Online.PlatformOrderID != "SW-778" || len(o.Lines) != 2 ||
		o.Lines[1].ItemID != nil || o.Total != 61000 || len(o.Kots) != 0 {
		t.Fatalf("online order = %+v", o)
	}

	// The waiter accepts: the KOT goes to the kitchen, the chicken is used, biryani goes sold out on the platforms.
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/online-status", map[string]any{"status": "accepted"}, &o)
	if o.Online.Status != "accepted" || len(o.Kots) != 1 || e.stockOf(f.owner, f.sid, f.chicken) != 0 {
		t.Fatalf("accepted = %+v", o)
	}
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/online-status", map[string]any{"status": "completed"}, nil); got != 409 {
		t.Fatalf("skip to completed: %d", got)
	}
	if got := e.do(f.waiter, "POST", S+"/orders/"+o.ID+"/online-status", map[string]any{"status": "cancelled", "reason": "x"}, nil); got != 403 {
		t.Fatalf("waiter cancels an accepted order: %d", got)
	}
	if got := e.do(f.biller, "POST", S+"/orders/"+o.ID+"/payments", map[string]any{"method": "cash", "amount": 100}, nil); got != 422 {
		t.Fatalf("paying an online order at the counter: %d", got)
	}
	e.runOnlineJobs()
	if st := sandboxCalls("order_status"); len(st) != 1 || st[0].Status != "accepted" || st[0].ExternalID != "UP-1001" {
		t.Fatalf("status calls = %+v", st)
	}
	if stock := sandboxCalls("stock"); len(stock) != 1 || len(stock[0].OutOfStock) != 1 || stock[0].OutOfStock[0] != f.biryani {
		t.Fatalf("stock calls = %+v", stock)
	}

	// The kitchen marks the ticket ready: the platform hears the order is ready for pickup.
	var kots []struct{ ID string }
	e.must(200, f.chef, "GET", S+"/kots", nil, &kots)
	e.must(200, f.chef, "PUT", S+"/kots/"+kots[0].ID+"/status", map[string]any{"status": "ready"}, nil)
	e.must(200, f.waiter, "GET", S+"/orders/"+o.ID, nil, &o)
	if o.Online.Status != "ready" {
		t.Fatalf("after the kitchen = %+v", o.Online)
	}

	// Rider updates; the platform completes the order. An old status doesn't move it back.
	e.must(200, user{}, "POST", webhook, map[string]any{"Rider": map[string]any{"ExternalID": "UP-1001", "Status": "assigned", "Name": "Vinod"}}, nil)
	e.must(200, user{}, "POST", webhook, map[string]any{"Status": map[string]any{"ExternalID": "UP-1001", "Status": "completed"}}, nil)
	e.must(200, user{}, "POST", webhook, map[string]any{"Status": map[string]any{"ExternalID": "UP-1001", "Status": "accepted"}}, nil)
	e.must(200, f.waiter, "GET", S+"/orders/"+o.ID, nil, &o)
	if o.Online.Status != "completed" || o.Status != "paid" || o.Paid != 61000 || o.Online.Rider.Name != "Vinod" {
		t.Fatalf("completed = %+v", o)
	}

	// A simulated order (cola only: biryani is sold out); accepted, then the customer cancels on the platform
	// before the kitchen starts: the colas come back.
	var sim struct{ OrderID string }
	e.must(201, f.owner, "POST", S+"/online/simulate", nil, &sim)
	e.must(200, f.waiter, "POST", S+"/orders/"+sim.OrderID+"/online-status", map[string]any{"status": "accepted"}, &o)
	if len(o.Lines) != 1 || o.Lines[0].Name != "Cola" || e.stockOf(f.owner, f.sid, f.cola) != 9 {
		t.Fatalf("simulated = %+v cola %v", o, e.stockOf(f.owner, f.sid, f.cola))
	}
	e.must(200, user{}, "POST", webhook, map[string]any{"Status": map[string]any{"ExternalID": o.Online.ExternalID, "Status": "cancelled",
		"Message": "customer cancelled"}}, nil)
	e.must(200, f.owner, "GET", S+"/orders/"+sim.OrderID, nil, &o)
	if o.Status != "cancelled" || o.Online.Status != "cancelled" || e.stockOf(f.owner, f.sid, f.cola) != 10 {
		t.Fatalf("cancelled = %+v cola %v", o, e.stockOf(f.owner, f.sid, f.cola))
	}

	// Buying chicken brings biryani back online.
	e.must(200, f.owner, "POST", S+"/stock/adjustments", map[string]any{"ingredientId": f.chicken, "change": 2, "reason": "purchase"}, nil)
	e.runOnlineJobs()
	if stock := sandboxCalls("stock"); len(stock) != 2 || len(stock[1].InStock) != 1 || stock[1].InStock[0] != f.biryani {
		t.Fatalf("stock calls = %+v", stock)
	}

	// Strangers see nothing; a disabled connection's webhook is gone.
	if got := e.do(stranger, "GET", S+"/orders", nil, nil); got != 404 {
		t.Fatalf("stranger orders: %d", got)
	}
	e.must(200, f.owner, "PUT", S+"/online/connections/sandbox", map[string]any{"platforms": []string{"swiggy"}, "enabled": false}, nil)
	if got := e.do(user{}, "POST", webhook, order, nil); got != 404 {
		t.Fatalf("disabled webhook: %d", got)
	}
	e.must(204, f.owner, "DELETE", S+"/online/connections/sandbox", nil, nil)
}

func TestModulesAreSeparate(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	S := "/stores/" + f.sid

	// Retail is off for this restaurant: its routes and roles don't exist here.
	if got := e.do(f.owner, "GET", "/businesses/"+f.bid+"/retail/products", nil, nil); got != 404 {
		t.Fatalf("retail route with retail off: %d", got)
	}
	if got := e.do(f.owner, "POST", S+"/members", map[string]any{"email": f.waiter.email, "role": "cashier"}, nil); got != 422 {
		t.Fatalf("cashier role with retail off: %d", got)
	}
	// Turn on retail (packaged snacks at the counter): the waiter can also be its cashier.
	var b bizResp
	e.must(200, f.owner, "PUT", "/businesses/"+f.bid+"/modules/retail", nil, &b)
	if len(b.Modules) != 2 {
		t.Fatalf("modules = %v", b.Modules)
	}
	var m struct{ Roles []string }
	e.must(201, f.owner, "POST", S+"/members", map[string]any{"email": f.waiter.email, "role": "cashier"}, &m)
	if len(m.Roles) != 2 {
		t.Fatalf("roles = %v", m.Roles)
	}
	p := struct{ ID string }{}
	e.must(201, f.owner, "POST", "/businesses/"+f.bid+"/retail/products", map[string]any{"name": "Banana chips 200g", "price": 9000}, &p)
	e.must(201, f.waiter, "POST", S+"/retail/sales", map[string]any{"id": "7f6b2f7e-6f40-4d9e-9a5b-2f0c1f6a1d10",
		"lines": []map[string]any{{"productId": p.ID, "quantity": 1}}, "payments": []map[string]any{{"method": "upi", "amount": 9000}}}, nil)

	// Taking the cashier role away leaves them a waiter.
	e.must(204, f.owner, "DELETE", S+"/members/"+f.waiter.id+"?role=cashier", nil, nil)
	if got := e.do(f.waiter, "GET", S+"/retail/catalog", nil, nil); got != 403 {
		t.Fatalf("catalog without cashier role: %d", got)
	}
	e.must(200, f.waiter, "GET", S+"/restaurant/floor", nil, nil)

	// A business keeps at least one module; turning restaurant off hides it (data kept) until it's back on.
	e.must(200, f.owner, "DELETE", "/businesses/"+f.bid+"/modules/restaurant", nil, nil)
	if got := e.do(f.owner, "GET", S+"/restaurant/tables", nil, nil); got != 404 {
		t.Fatalf("restaurant off: %d", got)
	}
	if got := e.do(f.owner, "DELETE", "/businesses/"+f.bid+"/modules/retail", nil, nil); got != 422 {
		t.Fatalf("removing the last module: %d", got)
	}
	e.must(200, f.owner, "PUT", "/businesses/"+f.bid+"/modules/restaurant", nil, nil)
	var tables []struct{ Name string }
	e.must(200, f.owner, "GET", S+"/restaurant/tables", nil, &tables)
	if len(tables) != 2 {
		t.Fatalf("tables after turning restaurant back on: %d", len(tables))
	}
	e.must(200, f.owner, "GET", "/businesses/"+f.bid, nil, &b)
	if b.Usage[restaurant.LimitMenuItems] != 3 || *b.Limits[restaurant.LimitMenuItems] != 100 {
		t.Fatalf("usage = %v limits = %v", b.Usage, b.Limits)
	}
}

// UrbanPiper sends back the pre-tax prices we pushed; the business enters prices with GST. The order must not
// read pre-tax prices as tax-inclusive, paid add-ons must be charged, and completion records what the platform
// charged (with its packaging charge and promotion).
func TestRestaurantOnlinePlatformMoney(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant() // prices include tax
	S := "/stores/" + f.sid + "/restaurant"
	var conn struct{ ID, WebhookToken string }
	e.must(200, f.owner, "PUT", S+"/online/connections/sandbox", map[string]any{"platforms": []string{"zomato"}}, &conn)
	webhook := "/public/restaurant/online/" + conn.ID + "/webhook/" + conn.WebhookToken
	// 2 × (₹250 biryani + ₹40 extra chicken) before 5% GST = ₹580 + ₹29 tax; + ₹30 packaging − ₹8.50 promo = ₹630.50
	e.must(200, user{}, "POST", webhook, map[string]any{"Order": map[string]any{
		"ExternalID": "Z-4815", "Platform": "zomato", "PricesExcludeTax": true,
		"Lines": []map[string]any{{"ItemRef": f.biryani, "Name": "Chicken biryani", "Quantity": 2, "UnitPrice": 25000, "Total": 58000,
			"Note": "+ Extra chicken"}},
		"Subtotal": 58000, "Tax": 2900, "Charges": 3000, "Discount": 850, "Total": 63050,
	}}, nil)
	var page struct{ Items []rOrder }
	e.must(200, f.waiter, "GET", S+"/orders?type=online", nil, &page)
	o := page.Items[0]
	if o.Lines[0].Quantity != 2 || o.Tax != 2900 || o.Total != 60900 {
		t.Fatalf("online order money = %+v", o)
	}
	var full struct {
		Online struct {
			PlatformTotal, PlatformCharges, PlatformDiscount int64
		}
		Payments []struct {
			Method string
			Amount int64
		}
		Paid   int64
		Status string
	}
	e.must(200, f.waiter, "GET", S+"/orders/"+o.ID, nil, &full)
	if full.Online.PlatformTotal != 63050 || full.Online.PlatformCharges != 3000 || full.Online.PlatformDiscount != 850 {
		t.Fatalf("platform money = %+v", full.Online)
	}
	e.must(200, f.waiter, "POST", S+"/orders/"+o.ID+"/online-status", map[string]any{"status": "accepted"}, nil)
	e.must(200, user{}, "POST", webhook, map[string]any{"Status": map[string]any{"ExternalID": "Z-4815", "Status": "completed"}}, nil)
	e.must(200, f.waiter, "GET", S+"/orders/"+o.ID, nil, &full)
	if full.Status != "paid" || full.Paid != 63050 || len(full.Payments) != 1 || full.Payments[0].Method != "online" || full.Payments[0].Amount != 63050 {
		t.Fatalf("completed = %+v", full)
	}
}
