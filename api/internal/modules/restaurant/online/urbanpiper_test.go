package online

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type recorded struct {
	method, path, auth string
	body               map[string]any
}

func fakeUrbanPiper(t *testing.T, status int) (*UrbanPiper, *[]recorded) {
	var got []recorded
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		got = append(got, recorded{r.Method, r.URL.Path, r.Header.Get("Authorization"), body})
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"status":"x"}`))
	}))
	t.Cleanup(srv.Close)
	return NewUrbanPiper(srv.URL + "/"), &got
}

var upConn = Conn{ID: "c1", LocationRef: "blr 01", Platforms: []string{"swiggy", "zomato"},
	Credentials: map[string]string{"username": "biz_42", "apiKey": "k3y"}}

func TestUrbanPiperCalls(t *testing.T) {
	up, got := fakeUrbanPiper(t, 200)
	ctx := context.Background()
	menu := Menu{PricesIncludeTax: true, Items: []MenuItem{
		{Ref: "p1", Name: "Biryani", CategoryRef: "c1", Category: "Mains", Price: 26250, TaxRateBps: 500, FoodType: "non_veg", InStock: true},
		{Ref: "p2", Name: "Water", CategoryRef: "uncategorized", Category: "Other", Price: 2000, InStock: false},
	}}
	if err := up.PushMenu(ctx, upConn, menu); err != nil {
		t.Fatal(err)
	}
	if err := up.SetStock(ctx, upConn, []string{"p1"}, []string{"p2"}); err != nil {
		t.Fatal(err)
	}
	if err := up.SetStoreOpen(ctx, upConn, []string{"zomato"}, false); err != nil {
		t.Fatal(err)
	}
	if err := up.SetOrderStatus(ctx, upConn, "9001", StatusReady, ""); err != nil {
		t.Fatal(err)
	}
	calls := *got
	if len(calls) != 5 {
		t.Fatalf("calls = %d", len(calls))
	}
	for _, c := range calls {
		if c.auth != "apikey biz_42:k3y" {
			t.Fatalf("auth = %q", c.auth)
		}
	}

	m := calls[0]
	if m.method != "POST" || m.path != "/external/api/v1/inventory/locations/blr 01/" {
		t.Fatalf("menu call = %s %s", m.method, m.path)
	}
	items := m.body["items"].([]any)
	first := items[0].(map[string]any)
	// 262.50 including 5% → 250.00 before tax.
	if first["ref_id"] != "p1" || first["price"].(float64) != 250 || first["available"] != true || first["current_stock"].(float64) != -1 {
		t.Fatalf("item = %v", first)
	}
	if items[1].(map[string]any)["available"] != false || len(m.body["categories"].([]any)) != 2 {
		t.Fatalf("menu = %v", m.body)
	}
	taxes := m.body["taxes"].([]any)
	cgst := taxes[0].(map[string]any)
	if len(taxes) != 2 || cgst["code"] != "CGST_500" || cgst["structure"].(map[string]any)["value"].(float64) != 2.5 {
		t.Fatalf("taxes = %v", taxes)
	}

	if s := calls[1]; s.path != "/hub/api/v1/items/" || s.body["action"] != "enable" || s.body["item_ref_ids"].([]any)[0] != "p1" ||
		s.body["location_ref_id"] != "blr 01" || len(s.body["platforms"].([]any)) != 2 {
		t.Fatalf("enable call = %+v", s)
	}
	if s := calls[2]; s.body["action"] != "disable" || s.body["item_ref_ids"].([]any)[0] != "p2" {
		t.Fatalf("disable call = %+v", s)
	}
	if s := calls[3]; s.path != "/hub/api/v1/location/" || s.body["action"] != "disable" || s.body["platforms"].([]any)[0] != "zomato" {
		t.Fatalf("store call = %+v", s)
	}
	if s := calls[4]; s.method != "PUT" || s.path != "/external/api/v1/orders/9001/status/" || s.body["new_status"] != "Food Ready" {
		t.Fatalf("status call = %+v", s)
	}
}

func TestCatalogueVegMarker(t *testing.T) {
	cat := buildCatalogue(Menu{Items: []MenuItem{
		{Ref: "a", Name: "Paneer tikka", FoodType: "veg"}, {Ref: "b", Name: "Biryani", FoodType: "non_veg"},
		{Ref: "c", Name: "Egg curry", FoodType: "egg"},
	}})
	for i, want := range []string{"1", "2", "3"} {
		if cat.Items[i].FoodType != want {
			t.Errorf("%s food_type = %q, want %q", cat.Items[i].Title, cat.Items[i].FoodType, want)
		}
	}
}

func TestUrbanPiperErrors(t *testing.T) {
	ctx := context.Background()
	up, _ := fakeUrbanPiper(t, 401)
	if err := up.SetStoreOpen(ctx, upConn, nil, true); !errors.Is(err, ErrPermanent) {
		t.Fatalf("401: %v", err)
	}
	up, _ = fakeUrbanPiper(t, 503)
	if err := up.SetStoreOpen(ctx, upConn, nil, true); err == nil || errors.Is(err, ErrPermanent) {
		t.Fatalf("503 should be retried: %v", err)
	}
	up, _ = fakeUrbanPiper(t, 429)
	if err := up.SetStoreOpen(ctx, upConn, nil, true); err == nil || errors.Is(err, ErrPermanent) {
		t.Fatalf("429 should be retried: %v", err)
	}
}

func TestUrbanPiperWebhooks(t *testing.T) {
	up := NewUrbanPiper("http://unused")
	order := `{
	  "order": {
	    "details": {"id": 4815162342, "channel": "zomato", "order_state": "Placed", "created": 1764500000000,
	      "order_subtotal": 500.0, "order_total": 546.5, "total_taxes": 25.0, "total_charges": 30.0, "discount": 8.5,
	      "instructions": "Less spicy", "ext_platforms": [{"name": "zomato", "id": "Z-99"}]},
	    "items": [{"merchant_id": "p1", "title": "Biryani", "quantity": 2, "price": 250.0, "total": 580.0,
	      "options_to_add": [{"title": "Raita", "price": 0}, {"title": "Extra chicken", "price": 40.0}]}],
	    "payment": [{"option": "prepaid", "amount": 546.5}]
	  },
	  "customer": {"name": "Asha", "phone": "+919811111111", "address": {"line_1": "12 MG Road", "city": "Bengaluru", "pin": "560001"}}
	}`
	ev, err := up.ParseWebhook([]byte(order))
	if err != nil || len(ev) != 1 || ev[0].Order == nil {
		t.Fatalf("order: %v %+v", err, ev)
	}
	o := ev[0].Order
	if o.ExternalID != "4815162342" || o.Platform != "zomato" || o.PlatformOrderID != "Z-99" || o.Total != 54650 || o.Discount != 850 ||
		o.Charges != 3000 || o.Tax != 2500 || o.PaymentMethod != "prepaid" || o.CustomerAddress != "12 MG Road, Bengaluru, 560001" ||
		!o.PlacedAt.Equal(time.UnixMilli(1764500000000)) {
		t.Fatalf("order = %+v", o)
	}
	// Paid add-ons are part of the unit price; UrbanPiper's prices are the pre-tax ones we pushed.
	if l := o.Lines[0]; l.ItemRef != "p1" || l.Quantity != 2 || l.UnitPrice != 29000 || l.Note != "+ Raita; + Extra chicken" ||
		!o.PricesExcludeTax {
		t.Fatalf("line = %+v", l)
	}

	ev, err = up.ParseWebhook([]byte(`{"order_id": 4815162342, "new_state": "Cancelled", "prev_state": "Acknowledged", "message": "Rider unavailable"}`))
	if err != nil || ev[0].Status == nil || ev[0].Status.Status != StatusCancelled || ev[0].Status.ExternalID != "4815162342" {
		t.Fatalf("status: %v %+v", err, ev)
	}
	ev, err = up.ParseWebhook([]byte(`{"order_id": "4815162342", "delivery_info": {"current_state": "out-for-delivery",
		"delivery_person_details": {"name": "Ravi", "phone": "+919800000000"}}}`))
	if err != nil || ev[0].Rider == nil || ev[0].Rider.Name != "Ravi" || ev[0].Rider.Status != "out-for-delivery" {
		t.Fatalf("rider: %v %+v", err, ev)
	}
	if ev, err := up.ParseWebhook([]byte(`{"something": "else"}`)); err != nil || len(ev) != 0 {
		t.Fatalf("unknown: %v %+v", err, ev)
	}
	if _, err := up.ParseWebhook([]byte(`not json`)); !errors.Is(err, ErrPermanent) {
		t.Fatalf("bad json: %v", err)
	}
}

func TestSealer(t *testing.T) {
	a, _ := NewSealer("one")
	b, _ := NewSealer("two")
	sealed, err := a.Seal(map[string]string{"apiKey": "secret"})
	if err != nil {
		t.Fatal(err)
	}
	got, err := a.Open(sealed)
	if err != nil || got["apiKey"] != "secret" {
		t.Fatalf("open: %v %v", got, err)
	}
	if _, err := b.Open(sealed); err == nil {
		t.Fatal("another key opened it")
	}
	tok, hash, _ := newToken()
	if !tokenMatches(tok, hash) || tokenMatches(tok+"x", hash) {
		t.Fatal("token check")
	}
}

func TestBackoff(t *testing.T) {
	if backoff(1) != 10*time.Second || backoff(3) != 40*time.Second || backoff(20) != 15*time.Minute {
		t.Fatal(backoff(1), backoff(3), backoff(20))
	}
}
