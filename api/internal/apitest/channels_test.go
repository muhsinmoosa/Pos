package apitest

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/channels"
	"github.com/muhsinmoosa/pos/api/internal/httpapi"
)

type channelsEnv struct {
	*env
	svc     *channels.Service
	worker  *channels.Worker
	sandbox *channels.Sandbox
}

func setupChannels(t *testing.T) *channelsEnv {
	ce := &channelsEnv{sandbox: &channels.Sandbox{}}
	sealer, err := channels.NewSealer("test-secret")
	if err != nil {
		t.Fatal(err)
	}
	ce.env = setup(t, func(pool *pgxpool.Pool, biz *business.Service) httpapi.Feature {
		ce.svc = channels.NewService(pool, biz, channels.Options{
			Providers: map[string]channels.Provider{"sandbox": ce.sandbox, "urbanpiper": channels.NewUrbanPiper("http://127.0.0.1:1")},
			Sealer:    sealer,
			PublicURL: "https://pos.example.com",
		})
		ce.worker = channels.NewWorker(ce.svc)
		return channels.NewHandlers(ce.svc)
	})
	return ce
}

// runJobs runs every due provider call.
func (ce *channelsEnv) runJobs() {
	ce.t.Helper()
	for range 10 {
		n, err := ce.worker.RunJobs(context.Background())
		if err != nil {
			ce.t.Fatal(err)
		}
		if n == 0 {
			return
		}
	}
}

func (ce *channelsEnv) calls(kind string) []channels.SandboxCall {
	var out []channels.SandboxCall
	for _, c := range ce.sandbox.Snapshot() {
		if c.Kind == kind {
			out = append(out, c)
		}
	}
	return out
}

type connResp struct {
	ID           string   `json:"id"`
	Provider     string   `json:"provider"`
	Platforms    []string `json:"platforms"`
	Enabled      bool     `json:"enabled"`
	WebhookURL   string   `json:"webhookUrl"`
	WebhookToken string   `json:"webhookToken"`
	PendingJobs  int      `json:"pendingJobs"`
}

type orderResp struct {
	ID              string `json:"id"`
	Platform        string `json:"platform"`
	PlatformOrderID string `json:"platformOrderId"`
	ExternalID      string `json:"externalId"`
	Status          string `json:"status"`
	CancelReason    string `json:"cancelReason"`
	StockDeducted   bool   `json:"stockDeducted"`
	Total           int64  `json:"total"`
	Rider           struct{ Status, Name, Phone string }
	Lines           []struct {
		ProductID *string `json:"productId"`
		Name      string  `json:"name"`
		Quantity  float64 `json:"quantity"`
	} `json:"lines"`
}

func (ce *channelsEnv) stock(owner user, sid, productID string) float64 {
	ce.t.Helper()
	var inv struct {
		Items []struct {
			Product  struct{ ID string }
			Quantity float64
		}
	}
	ce.must(200, owner, "GET", "/stores/"+sid+"/inventory?limit=200", nil, &inv)
	for _, it := range inv.Items {
		if it.Product.ID == productID {
			return it.Quantity
		}
	}
	ce.t.Fatalf("product %s not in inventory", productID)
	return 0
}

func TestOnlineOrders(t *testing.T) {
	ce := setupChannels(t)
	owner, cashier, stranger := newUser("owner"), newUser("cashier"), newUser("stranger")
	bid, sid := ce.newBusiness(owner, true)
	biryani := ce.product(owner, bid, map[string]any{"name": "Chicken biryani", "price": 25000, "taxRateBps": 500})
	cola := ce.product(owner, bid, map[string]any{"name": "Cola 500ml", "price": 4000, "taxRateBps": 1800})
	ce.must(200, owner, "POST", "/stores/"+sid+"/inventory/adjustments", map[string]any{"productId": biryani.ID, "change": 3, "reason": "receive"}, nil)
	ce.must(200, owner, "POST", "/stores/"+sid+"/inventory/adjustments", map[string]any{"productId": cola.ID, "change": 10, "reason": "receive"}, nil)
	ce.must(200, cashier, "GET", "/me", nil, nil)
	ce.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)

	// Connecting: owners and admins only; platforms and credentials are checked.
	sandbox := map[string]any{"platforms": []string{"zomato", "swiggy"}}
	if got := ce.do(cashier, "PUT", "/stores/"+sid+"/channels/sandbox", sandbox, nil); got != 403 {
		t.Fatalf("cashier connect: %d", got)
	}
	if got := ce.do(stranger, "PUT", "/stores/"+sid+"/channels/sandbox", sandbox, nil); got != 404 {
		t.Fatalf("stranger connect: %d", got)
	}
	var er errResp
	if got := ce.do(owner, "PUT", "/stores/"+sid+"/channels/sandbox", map[string]any{"platforms": []string{"ubereats"}}, &er); got != 422 || er.Field != "platforms" {
		t.Fatalf("bad platform: %d %+v", got, er)
	}
	if got := ce.do(owner, "PUT", "/stores/"+sid+"/channels/urbanpiper", map[string]any{"platforms": []string{"swiggy"}, "locationRef": "store-1"}, &er); got != 422 ||
		er.Field != "credentials" {
		t.Fatalf("urbanpiper without credentials: %d %+v", got, er)
	}
	if got := ce.do(owner, "PUT", "/stores/"+sid+"/channels/doordash", sandbox, nil); got != 404 {
		t.Fatalf("unknown provider: %d", got)
	}
	var conn connResp
	ce.must(200, owner, "PUT", "/stores/"+sid+"/channels/sandbox", sandbox, &conn)
	if conn.WebhookToken == "" || !strings.HasSuffix(conn.WebhookURL, "/public/channels/"+conn.ID+"/webhook/"+conn.WebhookToken) ||
		!strings.HasPrefix(conn.WebhookURL, "https://pos.example.com/") || !slices.Equal(conn.Platforms, []string{"swiggy", "zomato"}) {
		t.Fatalf("connection = %+v", conn)
	}
	// The token is shown once.
	var conns []connResp
	ce.must(200, cashier, "GET", "/stores/"+sid+"/channels", nil, &conns)
	if len(conns) != 1 || conns[0].WebhookToken != "" || strings.Contains(conns[0].WebhookURL, conn.WebhookToken) {
		t.Fatalf("connections = %+v", conns)
	}
	webhook := "/public/channels/" + conn.ID + "/webhook/" + conn.WebhookToken

	// Online menu: list both products; one push sends them.
	if got := ce.do(cashier, "PUT", "/stores/"+sid+"/channel-items/"+biryani.ID, map[string]any{"listed": true}, nil); got != 403 {
		t.Fatalf("cashier lists item: %d", got)
	}
	ce.must(200, owner, "PUT", "/stores/"+sid+"/channel-items/"+biryani.ID, map[string]any{"listed": true}, nil)
	ce.must(200, owner, "PUT", "/stores/"+sid+"/channel-items/"+cola.ID, map[string]any{"listed": true}, nil)
	var items struct {
		Items []struct {
			ProductID string
			Listed    bool
			InStock   bool
		}
		Total int
	}
	ce.must(200, owner, "GET", "/stores/"+sid+"/channel-items?listed=true", nil, &items)
	if items.Total != 2 || !items.Items[0].Listed || !items.Items[0].InStock {
		t.Fatalf("items = %+v", items)
	}
	ce.runJobs()
	menus := ce.calls("menu")
	if len(menus) != 1 || len(menus[0].Menu.Items) != 2 || !menus[0].Menu.PricesIncludeTax {
		t.Fatalf("menu pushes = %+v", menus)
	}

	// An order arrives. A wrong token is an unknown URL; resending changes nothing.
	order := map[string]any{"Order": map[string]any{
		"ExternalID": "UP-1001", "Platform": "swiggy", "PlatformOrderID": "SW-778", "CustomerName": "Asha",
		"Lines": []map[string]any{
			{"ItemRef": biryani.ID, "Name": "Chicken biryani", "Quantity": 2, "UnitPrice": 25000, "Total": 50000},
			{"ItemRef": "not-ours", "Name": "Gulab jamun", "Quantity": 1, "UnitPrice": 6000, "Total": 6000},
		},
		"Subtotal": 56000, "Total": 56000,
	}}
	if got := ce.do(user{}, "POST", "/public/channels/"+conn.ID+"/webhook/wrong", order, nil); got != 404 {
		t.Fatalf("wrong token: %d", got)
	}
	ce.must(200, user{}, "POST", webhook, order, nil)
	ce.must(200, user{}, "POST", webhook, order, nil)
	var page struct {
		Items []orderResp
		Total int
	}
	ce.must(200, cashier, "GET", "/stores/"+sid+"/online-orders?status=open", nil, &page)
	if page.Total != 1 {
		t.Fatalf("open orders = %d", page.Total)
	}
	o1 := page.Items[0]
	if o1.Status != "placed" || o1.Platform != "swiggy" || o1.PlatformOrderID != "SW-778" || o1.Total != 56000 || len(o1.Lines) != 2 ||
		o1.Lines[0].ProductID == nil || *o1.Lines[0].ProductID != biryani.ID || o1.Lines[1].ProductID != nil {
		t.Fatalf("order = %+v", o1)
	}

	// The cashier accepts: stock goes down, the platform is told.
	ce.must(200, cashier, "POST", "/stores/"+sid+"/online-orders/"+o1.ID+"/status", map[string]any{"status": "accepted"}, &o1)
	if o1.Status != "accepted" || !o1.StockDeducted || ce.stock(owner, sid, biryani.ID) != 1 {
		t.Fatalf("accepted = %+v, stock %v", o1, ce.stock(owner, sid, biryani.ID))
	}
	if got := ce.do(cashier, "POST", "/stores/"+sid+"/online-orders/"+o1.ID+"/status", map[string]any{"status": "completed"}, &er); got != 409 {
		t.Fatalf("skip to completed: %d", got)
	}
	if got := ce.do(cashier, "POST", "/stores/"+sid+"/online-orders/"+o1.ID+"/status", map[string]any{"status": "cancelled"}, &er); got != 422 ||
		er.Field != "reason" {
		t.Fatalf("cancel without reason: %d %+v", got, er)
	}
	if got := ce.do(owner, "DELETE", "/stores/"+sid+"/channels/sandbox", nil, nil); got != 409 {
		t.Fatalf("disconnect with open orders: %d", got)
	}
	ce.runJobs()
	if st := ce.calls("order_status"); len(st) != 1 || st[0].ExternalID != "UP-1001" || st[0].Status != "accepted" {
		t.Fatalf("status calls = %+v", st)
	}

	// A simulated order takes the last biryani: it goes sold out online.
	var o2 orderResp
	ce.must(201, owner, "POST", "/stores/"+sid+"/online-orders/simulate", nil, &o2)
	if len(o2.Lines) != 2 || o2.Lines[0].Name != "Chicken biryani" || o2.Lines[0].Quantity != 1 {
		t.Fatalf("simulated = %+v", o2)
	}
	ce.must(200, cashier, "POST", "/stores/"+sid+"/online-orders/"+o2.ID+"/status", map[string]any{"status": "accepted"}, nil)
	ce.runJobs()
	stock := ce.calls("stock")
	if len(stock) != 1 || !slices.Equal(stock[0].OutOfStock, []string{biryani.ID}) || len(stock[0].InStock) != 0 {
		t.Fatalf("stock calls = %+v", stock)
	}

	// The customer cancels on the platform: stock comes back, and the item is back online.
	ce.must(200, user{}, "POST", webhook, map[string]any{"Status": map[string]any{"ExternalID": o2.ExternalID, "Status": "cancelled",
		"Message": "Customer cancelled"}}, nil)
	ce.must(200, owner, "GET", "/stores/"+sid+"/online-orders/"+o2.ID, nil, &o2)
	if o2.Status != "cancelled" || o2.CancelReason != "Customer cancelled" || o2.StockDeducted || ce.stock(owner, sid, biryani.ID) != 1 {
		t.Fatalf("cancelled = %+v", o2)
	}
	if err := ce.svc.ReconcileAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	ce.runJobs()
	if stock = ce.calls("stock"); len(stock) != 2 || !slices.Equal(stock[1].InStock, []string{biryani.ID}) {
		t.Fatalf("stock calls = %+v", stock)
	}

	// Staff switch cola off by hand.
	ce.must(200, owner, "PUT", "/stores/"+sid+"/channel-items/"+cola.ID, map[string]any{"available": false}, nil)
	ce.runJobs()
	if stock = ce.calls("stock"); len(stock) != 3 || !slices.Equal(stock[2].OutOfStock, []string{cola.ID}) {
		t.Fatalf("stock calls = %+v", stock)
	}

	// Rider updates; the order is marked ready, then completed by the platform. Old statuses don't move it back.
	ce.must(200, user{}, "POST", webhook, map[string]any{"Rider": map[string]any{"ExternalID": "UP-1001", "Status": "assigned",
		"Name": "Ravi", "Phone": "+919800000000"}}, nil)
	ce.must(200, cashier, "POST", "/stores/"+sid+"/online-orders/"+o1.ID+"/status", map[string]any{"status": "ready"}, nil)
	ce.must(200, user{}, "POST", webhook, map[string]any{"Status": map[string]any{"ExternalID": "UP-1001", "Status": "completed"}}, nil)
	ce.must(200, user{}, "POST", webhook, map[string]any{"Status": map[string]any{"ExternalID": "UP-1001", "Status": "accepted"}}, nil)
	ce.must(200, cashier, "GET", "/stores/"+sid+"/online-orders/"+o1.ID, nil, &o1)
	if o1.Status != "completed" || o1.Rider.Name != "Ravi" || o1.Rider.Status != "assigned" || ce.stock(owner, sid, biryani.ID) != 1 {
		t.Fatalf("completed = %+v", o1)
	}

	var moves []struct{ Reason string }
	ce.must(200, owner, "GET", "/stores/"+sid+"/inventory/"+biryani.ID+"/movements", nil, &moves)
	online := 0
	for _, m := range moves {
		if m.Reason == "online_order" {
			online++
		}
	}
	if online != 3 { // two accepts, one cancellation
		t.Fatalf("movements = %+v", moves)
	}

	// Strangers see nothing; a disabled connection's webhook is gone.
	if got := ce.do(stranger, "GET", "/stores/"+sid+"/online-orders", nil, nil); got != 404 {
		t.Fatalf("stranger orders: %d", got)
	}
	ce.must(200, owner, "PUT", "/stores/"+sid+"/channels/sandbox", map[string]any{"platforms": []string{"swiggy"}, "enabled": false}, nil)
	if got := ce.do(user{}, "POST", webhook, order, nil); got != 404 {
		t.Fatalf("disabled webhook: %d", got)
	}
	ce.must(204, owner, "DELETE", "/stores/"+sid+"/channels/sandbox", nil, nil)
}
