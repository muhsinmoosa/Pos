package apitest

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/business/payments"
)

// UPI QR codes made and confirmed by a payment provider (settings: upiProvider), next to the cashier-confirmed ones.

type qrIntent struct {
	ID, Status, Method, Provider, ProviderRef, Link, QRImage, Error string
	ProviderConfirmed                                               bool
}

func TestProviderUPIQR(t *testing.T) {
	g := setupGrowth(t)
	bid, sid, owner, _, cashier := g.indianShop("IN", "")
	settings := "/businesses/" + bid + "/settings/payments"
	base := "/stores/" + sid + "/payments"
	var er struct{ Field, Message string }

	// What the server offers, and nothing changes until the business chooses a provider.
	var gs struct {
		Payments  struct{ UPIProvider, UPIVPA string }
		Available struct {
			UPIProviders      []string
			UPIProviderFields map[string][]struct{ Name string }
		}
	}
	g.must(200, owner, "GET", "/businesses/"+bid+"/settings", nil, &gs)
	if len(gs.Available.UPIProviders) != 1 || gs.Available.UPIProviders[0] != "sandbox" || gs.Available.UPIProviderFields["sandbox"] == nil ||
		gs.Payments.UPIProvider != "" {
		t.Fatalf("settings = %+v", gs)
	}
	if got := g.do(owner, "PUT", settings, map[string]any{"upiProvider": "nope"}, &er); got != 422 || er.Field != "upiProvider" {
		t.Fatalf("unknown provider: %d %+v", got, er)
	}
	if got := g.do(cashier, "PUT", settings, map[string]any{"upiProvider": "sandbox"}, nil); got != 403 && got != 404 {
		t.Fatalf("cashier chooses a provider: %d", got)
	}
	// No UPI ID is needed with a provider.
	g.must(200, owner, "PUT", settings, map[string]any{"upiProvider": "sandbox"}, &gs)
	if gs.Payments.UPIProvider != "sandbox" {
		t.Fatalf("saved = %+v", gs.Payments)
	}

	// Start → the provider's picture, pending → the provider says paid → a sale uses it, once.
	rice := g.product(owner, bid, map[string]any{"name": "Rice", "unit": "kg", "price": 10000})
	var p qrIntent
	g.must(201, cashier, "POST", base, map[string]any{"method": "upi", "amount": 10000, "refModule": "retail", "refNo": "MAIN-1"}, &p)
	if p.Status != "pending" || p.Provider != "sandbox" || !strings.HasPrefix(p.ProviderRef, "sbxqr_") || p.Link != "" ||
		!strings.HasPrefix(p.QRImage, "data:image/png;base64,") || !p.ProviderConfirmed {
		p.QRImage = p.QRImage[:min(len(p.QRImage), 40)]
		t.Fatalf("started = %+v", p)
	}
	sales := "/stores/" + sid + "/retail/sales"
	sale := map[string]any{"id": uuid.NewString(), "lines": []map[string]any{{"productId": rice.ID, "quantity": 1}},
		"payments": []map[string]any{{"method": "upi", "amount": 10000, "intentId": p.ID}}}
	if got := g.do(cashier, "POST", sales, sale, &er); got != 409 {
		t.Fatalf("unpaid intent: %d %+v", got, er)
	}
	// The cashier can't wave it through.
	if got := g.do(cashier, "POST", base+"/"+p.ID+"/confirm", nil, &er); got != 422 || er.Field != "method" || !strings.Contains(er.Message, "provider") {
		t.Fatalf("confirm: %d %+v", got, er)
	}
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "succeeded" || p.QRImage != "" || !p.ProviderConfirmed {
		t.Fatalf("paid = %+v", p)
	}
	var s retailSale
	g.must(201, cashier, "POST", sales, sale, &s)
	sale["id"] = uuid.NewString()
	if got := g.do(cashier, "POST", sales, sale, &er); got != 409 {
		t.Fatalf("intent used twice: %d %+v", got, er)
	}
	if got := g.do(cashier, "POST", base+"/"+p.ID+"/cancel", nil, &er); got != 409 {
		t.Fatalf("cancel a paid one: %d %+v", got, er)
	}
	var audits int
	if err := g.pool.QueryRow(t.Context(), `SELECT count(*) FROM audit_log WHERE business_id = $1 AND action = 'payment.upi_confirmed'`, bid).
		Scan(&audits); err != nil || audits != 0 {
		t.Fatalf("audits = %d %v", audits, err)
	}

	// A code that expires unpaid fails with the provider's message.
	g.must(201, cashier, "POST", base, map[string]any{"method": "upi", "amount": 10013}, &p)
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "failed" || !strings.Contains(p.Error, "expired") {
		t.Fatalf("expired = %+v", p)
	}
	// One still waiting can be cancelled; the provider closes the code.
	g.must(201, cashier, "POST", base, map[string]any{"method": "upi", "amount": 10042}, &p)
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "pending" {
		t.Fatalf("waiting = %+v", p)
	}
	g.must(200, cashier, "POST", base+"/"+p.ID+"/cancel", nil, &p)
	if p.Status != "cancelled" {
		t.Fatalf("cancelled = %+v", p)
	}
	if got := g.do(cashier, "POST", base+"/"+p.ID+"/cancel", nil, &er); got != 409 {
		t.Fatalf("cancel twice: %d %+v", got, er)
	}
	// Paid just before the cancel: the payment wins.
	g.must(201, cashier, "POST", base, map[string]any{"method": "upi", "amount": 10077}, &p)
	if got := g.do(cashier, "POST", base+"/"+p.ID+"/cancel", nil, &er); got != 409 || !strings.Contains(er.Message, "already paid") {
		t.Fatalf("cancel a paid code: %d %+v", got, er)
	}
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "succeeded" {
		t.Fatalf("after the refused cancel = %+v", p)
	}

	// Back to the cashier confirming: the QR is ours again and needs the UPI ID.
	g.must(200, owner, "PUT", settings, map[string]any{"upiProvider": "", "upiVpa": "kochimart@okaxis"}, nil)
	g.must(201, cashier, "POST", base, map[string]any{"method": "upi", "amount": 10000}, &p)
	if p.Provider != "upi_qr" || !strings.HasPrefix(p.Link, "upi://pay?") || p.QRImage != "" || p.ProviderConfirmed {
		t.Fatalf("cashier-confirmed = %+v", p)
	}
	g.must(200, cashier, "POST", base+"/"+p.ID+"/confirm", nil, &p)
	if p.Status != "succeeded" {
		t.Fatalf("confirmed = %+v", p)
	}
}

// fakeRazorpay is Razorpay's QR Codes API for one code; paid is set by the test.
type fakeRazorpay struct {
	mu     sync.Mutex
	url    string
	paid   bool
	closed bool
	body   map[string]any
}

func (f *fakeRazorpay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.URL.Path == "/i/qr1" {
		_, _ = w.Write([]byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"))
		return
	}
	if u, p, _ := r.BasicAuth(); u != "rzp_test_1" || p != "key-secret-1" {
		w.WriteHeader(401)
		_, _ = w.Write([]byte(`{"error":{"code":"BAD_REQUEST_ERROR","description":"Authentication failed"}}`))
		return
	}
	switch {
	case r.Method == "POST" && r.URL.Path == "/v1/payments/qr_codes":
		f.body = nil
		_ = json.NewDecoder(r.Body).Decode(&f.body)
		f.paid, f.closed = false, false
	case r.Method == "POST" && r.URL.Path == "/v1/payments/qr_codes/qr_1/close":
		f.closed = true
	case r.Method == "GET" && r.URL.Path == "/v1/payments/qr_codes/qr_1":
	default:
		w.WriteHeader(404)
		return
	}
	res := map[string]any{"id": "qr_1", "image_url": f.url + "/i/qr1", "status": "active", "payments_amount_received": 0, "close_reason": nil}
	if f.paid {
		res["status"], res["payments_amount_received"], res["close_reason"] = "closed", f.body["payment_amount"], "paid"
	} else if f.closed {
		res["status"], res["close_reason"] = "closed", "on_demand"
	}
	_ = json.NewEncoder(w).Encode(res)
}

func TestRazorpayUPIQR(t *testing.T) {
	g := setupGrowth(t)
	fake := &fakeRazorpay{}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	fake.url = srv.URL
	in := business.DevIntegrations()
	in.UPIQR["razorpay"] = payments.RazorpayQR{BaseURL: srv.URL}
	g.biz.SetIntegrations(in)

	bid, sid, owner, _, cashier := g.indianShop("IN", "")
	settings := "/businesses/" + bid + "/settings/payments"
	base := "/stores/" + sid + "/payments"
	var er struct{ Field, Message string }

	// Choosing a provider needs the business's account with it.
	if got := g.do(owner, "PUT", settings, map[string]any{"upiProvider": "razorpay"}, &er); got != 422 || er.Field != "credentials.razorpay" {
		t.Fatalf("no account: %d %+v", got, er)
	}
	if got := g.do(owner, "PUT", settings, map[string]any{"upiProvider": "razorpay",
		"credentials": map[string]any{"razorpay": map[string]string{"keyId": "rzp_test_1"}}}, &er); got != 422 || er.Field != "credentials.razorpay.keySecret" {
		t.Fatalf("no secret: %d %+v", got, er)
	}
	var gs struct {
		Payments struct {
			UPIProvider string
			Connected   []string
		}
	}
	g.must(200, owner, "PUT", settings, map[string]any{"upiProvider": "razorpay",
		"credentials": map[string]any{"razorpay": map[string]string{"keyId": "rzp_test_1", "keySecret": "key-secret-1"}}}, &gs)
	if gs.Payments.UPIProvider != "razorpay" || len(gs.Payments.Connected) != 1 || gs.Payments.Connected[0] != "razorpay" {
		t.Fatalf("saved = %+v", gs.Payments)
	}
	// Saving again without the credentials keeps them; the secret is never sent back or stored in clear.
	var raw json.RawMessage
	g.must(200, owner, "PUT", settings, map[string]any{"upiProvider": "razorpay"}, &raw)
	var stored string
	if err := g.pool.QueryRow(t.Context(), `SELECT payments::text FROM business_settings WHERE business_id = $1`, bid).Scan(&stored); err != nil ||
		strings.Contains(stored, "key-secret-1") || strings.Contains(string(raw), "key-secret-1") || strings.Contains(string(raw), "sealed") {
		t.Fatalf("secret shown: %v %s %s", err, stored, raw)
	}
	// The account can't be removed while the provider is chosen.
	if got := g.do(owner, "PUT", settings, map[string]any{"upiProvider": "razorpay", "credentials": map[string]any{"razorpay": nil}}, &er); got != 422 ||
		er.Field != "credentials.razorpay" {
		t.Fatalf("remove the account in use: %d %+v", got, er)
	}

	var p qrIntent
	g.must(201, cashier, "POST", base, map[string]any{"method": "upi", "amount": 11850, "refNo": "MAIN-7"}, &p)
	if p.Provider != "razorpay" || p.ProviderRef != "qr_1" || !strings.HasPrefix(p.QRImage, "data:image/png;base64,") || p.Link != "" {
		t.Fatalf("started = %+v", p)
	}
	fake.mu.Lock()
	b := fake.body
	fake.mu.Unlock()
	if b["payment_amount"] != float64(11850) || b["usage"] != "single_use" || b["name"] != "Kochi Mart" || b["description"] != "Bill MAIN-7" {
		t.Fatalf("create body = %v", b)
	}
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "pending" {
		t.Fatalf("waiting = %+v", p)
	}
	fake.mu.Lock()
	fake.paid = true
	fake.mu.Unlock()
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "succeeded" || p.Error != "" {
		t.Fatalf("paid = %+v", p)
	}

	// Cancel closes the code at Razorpay.
	g.must(201, cashier, "POST", base, map[string]any{"method": "upi", "amount": 500}, &p)
	g.must(200, cashier, "POST", base+"/"+p.ID+"/cancel", nil, &p)
	fake.mu.Lock()
	closed := fake.closed
	fake.mu.Unlock()
	if p.Status != "cancelled" || !closed {
		t.Fatalf("cancelled = %+v, closed at the provider %v", p, closed)
	}

	// Wrong keys: no QR code, and the cashier is told why.
	g.must(200, owner, "PUT", settings, map[string]any{"upiProvider": "razorpay",
		"credentials": map[string]any{"razorpay": map[string]string{"keySecret": "wrong"}}}, nil)
	if got := g.do(cashier, "POST", base, map[string]any{"method": "upi", "amount": 500}, &er); got != 409 || er.Field != "upiProvider" ||
		!strings.Contains(er.Message, "Authentication failed") {
		t.Fatalf("wrong keys: %d %+v", got, er)
	}
}
