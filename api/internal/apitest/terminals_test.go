package apitest

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/business/payments"
)

// fakeEzetap is a Razorpay POS (Ezetap p2p) cloud: each pay request waits on the device; the test decides the
// outcome with next.
type fakeEzetap struct {
	mu    sync.Mutex
	next  string // messageCode/status reply for status calls: "done", "declined", "pending"
	calls []map[string]any
}

func (f *fakeEzetap) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	f.mu.Lock()
	defer f.mu.Unlock()
	body["_path"] = r.URL.Path
	f.calls = append(f.calls, body)
	if body["appKey"] != "app-key-1" {
		_, _ = w.Write([]byte(`{"success":false,"errorCode":"EZETAP_0000001","errorMessage":"Invalid credentials"}`))
		return
	}
	switch {
	case strings.HasSuffix(r.URL.Path, "/pay"):
		_, _ = w.Write([]byte(`{"success":true,"p2pRequestId":"P2P-1","messageCode":"P2P_DEVICE_RECEIVED"}`))
	case strings.HasSuffix(r.URL.Path, "/status"):
		switch f.next {
		case "done":
			_, _ = w.Write([]byte(`{"success":true,"messageCode":"P2P_DEVICE_TXN_DONE","status":"AUTHORIZED"}`))
		case "declined":
			_, _ = w.Write([]byte(`{"success":true,"messageCode":"P2P_DEVICE_TXN_DONE","status":"FAILED","message":"Card declined"}`))
		default:
			_, _ = w.Write([]byte(`{"success":true,"messageCode":"P2P_STATUS_QUEUED"}`))
		}
	case strings.HasSuffix(r.URL.Path, "/cancel"):
		_, _ = w.Write([]byte(`{"success":true}`))
	}
}

func (f *fakeEzetap) last() map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls[len(f.calls)-1]
}

func TestCardTerminals(t *testing.T) {
	g := setupGrowth(t)
	fake := &fakeEzetap{}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	in := business.DevIntegrations()
	in.Terminals["razorpay_pos"] = payments.Ezetap{BaseURL: srv.URL}
	g.biz.SetIntegrations(in)

	bid, sid, owner, _, cashier := g.indianShop("IN", "")
	settings := "/businesses/" + bid + "/settings/payments"
	base := "/stores/" + sid + "/payments"
	var er struct{ Field, Message string }

	// The server lists what each provider asks for.
	var gs struct {
		Payments struct {
			Terminals []struct{ ID, Name, Provider, StoreID string }
			Connected []string
		}
		Available struct {
			TerminalFields map[string][]struct {
				Name           string
				Secret, Device bool
			}
		}
	}
	g.must(200, owner, "GET", "/businesses/"+bid+"/settings", nil, &gs)
	if f := gs.Available.TerminalFields["razorpay_pos"]; len(f) != 3 || !f[1].Secret || !f[2].Device {
		t.Fatalf("fields = %+v", gs.Available.TerminalFields)
	}

	ezetap := map[string]any{"name": "Counter 1", "provider": "razorpay_pos", "storeId": sid, "device": map[string]string{"deviceId": "1491001234"}}
	// A terminal needs the business's account first, and its device fields.
	if got := g.do(owner, "PUT", settings, map[string]any{"terminals": []any{ezetap}}, &er); got != 422 || er.Field != "credentials.razorpay_pos" {
		t.Fatalf("no account: %d %+v", got, er)
	}
	if got := g.do(owner, "PUT", settings, map[string]any{"credentials": map[string]any{"razorpay_pos": map[string]string{"username": "9999911111"}}}, &er); got != 422 || er.Field != "credentials.razorpay_pos.appKey" {
		t.Fatalf("missing app key: %d %+v", got, er)
	}
	noDevice := map[string]any{"name": "Counter 2", "provider": "razorpay_pos"}
	creds := map[string]any{"razorpay_pos": map[string]string{"username": "9999911111", "appKey": "app-key-1"}}
	if got := g.do(owner, "PUT", settings, map[string]any{"credentials": creds, "terminals": []any{noDevice}}, &er); got != 422 || er.Field != "terminals.0.device.deviceId" {
		t.Fatalf("missing device: %d %+v", got, er)
	}
	if got := g.do(cashier, "PUT", settings, map[string]any{"credentials": creds}, nil); got != 403 && got != 404 {
		t.Fatalf("cashier sets credentials: %d", got)
	}
	sandbox := map[string]any{"id": "sbx", "name": "Counter 2", "provider": "sandbox"}
	g.must(200, owner, "PUT", settings, map[string]any{"credentials": creds, "terminals": []any{ezetap, sandbox}}, &gs)
	if len(gs.Payments.Terminals) != 2 || gs.Payments.Terminals[0].ID == "" || len(gs.Payments.Connected) != 1 {
		t.Fatalf("saved = %+v", gs.Payments)
	}
	ezID := gs.Payments.Terminals[0].ID

	// Secrets are never sent back, not even to the owner, and aren't stored in clear.
	for _, u := range []user{owner, cashier} {
		var res json.RawMessage
		g.must(200, u, "GET", "/businesses/"+bid+"/settings", nil, &res)
		if strings.Contains(string(res), "app-key-1") || strings.Contains(string(res), "sealed") {
			t.Fatalf("secret in GET: %s", res)
		}
	}
	var stored string
	if err := g.pool.QueryRow(t.Context(), `SELECT payments::text FROM business_settings WHERE business_id = $1`, bid).Scan(&stored); err != nil ||
		strings.Contains(stored, "app-key-1") {
		t.Fatalf("stored in clear: %v %s", err, stored)
	}

	// Two terminals in the store: the counter must say which.
	if got := g.do(cashier, "POST", base, map[string]any{"method": "card", "amount": 11850}, &er); got != 422 || er.Field != "terminal" {
		t.Fatalf("no terminal chosen: %d %+v", got, er)
	}
	if got := g.do(cashier, "POST", base, map[string]any{"method": "card", "amount": 11850, "terminal": "nope"}, &er); got != 422 || er.Field != "terminal" {
		t.Fatalf("unknown terminal: %d %+v", got, er)
	}
	var p struct{ ID, Status, Provider, ProviderRef, Terminal, Error string }
	g.must(201, cashier, "POST", base, map[string]any{"method": "card", "amount": 11850, "refNo": "MAIN-7", "terminal": ezID}, &p)
	if p.Provider != "razorpay_pos" || p.ProviderRef != "P2P-1" || p.Terminal != ezID || p.Status != "pending" {
		t.Fatalf("started = %+v", p)
	}
	if c := fake.last(); c["amount"] != "118.50" || c["username"] != "9999911111" || c["pushTo"].(map[string]any)["deviceId"] != "1491001234|ezetap_android" {
		t.Fatalf("pay call = %v", c)
	}
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "pending" {
		t.Fatalf("still on the device = %+v", p)
	}
	fake.next = "done"
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "succeeded" {
		t.Fatalf("approved = %+v", p)
	}
	fake.next = "declined"
	g.must(201, cashier, "POST", base, map[string]any{"method": "card", "amount": 5000, "terminal": ezID}, &p)
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "failed" || p.Error != "Card declined" {
		t.Fatalf("declined = %+v", p)
	}
	fake.next = "pending"
	g.must(201, cashier, "POST", base, map[string]any{"method": "card", "amount": 5000, "terminal": ezID}, &p)
	g.must(200, cashier, "POST", base+"/"+p.ID+"/cancel", nil, &p)
	if p.Status != "cancelled" || !strings.HasSuffix(fake.last()["_path"].(string), "/cancel") {
		t.Fatalf("cancelled = %+v %v", p, fake.last())
	}

	// Saving again without credentials keeps them; a changed key is used from then on; null removes the account.
	g.must(200, owner, "PUT", settings, map[string]any{"terminals": []any{ezetap}}, &gs)
	ezID = gs.Payments.Terminals[0].ID
	g.must(201, cashier, "POST", base, map[string]any{"method": "card", "amount": 5000}, &p) // the store's only terminal now
	g.must(200, owner, "PUT", settings, map[string]any{"terminals": []any{ezetap},
		"credentials": map[string]any{"razorpay_pos": map[string]string{"appKey": "wrong"}}}, nil)
	if got := g.do(cashier, "POST", base, map[string]any{"method": "card", "amount": 5000}, &er); got != 409 || !strings.Contains(er.Message, "Invalid credentials") {
		t.Fatalf("refused by the provider: %d %+v", got, er)
	}
	if got := g.do(owner, "PUT", settings, map[string]any{"terminals": []any{ezetap}, "credentials": map[string]any{"razorpay_pos": nil}}, &er); got != 422 {
		t.Fatalf("removing the account a terminal uses: %d", got)
	}
	g.must(200, owner, "PUT", settings, map[string]any{"terminals": []any{}, "credentials": map[string]any{"razorpay_pos": nil}}, &gs)
	if len(gs.Payments.Connected) != 0 {
		t.Fatalf("connected = %+v", gs.Payments.Connected)
	}

	// A terminal can't be put in another business's store.
	oowner := newUser("other")
	ob, _ := g.newBusiness(oowner, true)
	if got := g.do(oowner, "PUT", "/businesses/"+ob+"/settings/payments", map[string]any{"terminals": []any{sandbox,
		map[string]any{"name": "X", "provider": "sandbox", "storeId": sid}}}, &er); got != 422 || er.Field != "terminals" {
		t.Fatalf("other business's store: %d %+v", got, er)
	}
}
