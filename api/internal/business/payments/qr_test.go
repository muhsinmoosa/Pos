package payments

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A 1×1 PNG.
const tinyPNG = "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"

func TestRazorpayQR(t *testing.T) {
	var (
		got   map[string]any
		calls []string
		reply = map[string]string{}
		code  = map[string]int{}
		image = tinyPNG
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		if r.URL.Path == "/i/abc" {
			_, _ = w.Write([]byte(image))
			return
		}
		if u, p, ok := r.BasicAuth(); !ok || u != "rzp_test_1" || p != "secret-1" {
			w.WriteHeader(401)
			_, _ = w.Write([]byte(`{"error":{"code":"BAD_REQUEST_ERROR","description":"Authentication failed"}}`))
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/v1/payments/qr_codes" {
			if r.Header.Get("Content-Type") != "application/json" {
				t.Errorf("content-type %q", r.Header.Get("Content-Type"))
			}
			got = nil
			if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
				t.Errorf("body: %v", err)
			}
		}
		key := r.Method + " " + r.URL.Path
		if c := code[key]; c != 0 {
			w.WriteHeader(c)
		}
		_, _ = w.Write([]byte(strings.ReplaceAll(reply[key], "{srv}", srv.URL)))
	}))
	t.Cleanup(srv.Close)

	r := RazorpayQR{BaseURL: srv.URL + "/"}
	a := Account{Creds: map[string]string{"keyId": "rzp_test_1", "keySecret": "secret-1"}}
	ctx := context.Background()
	closeBy := time.Unix(1900000000, 0)
	const create, one, cl = "POST /v1/payments/qr_codes", "GET /v1/payments/qr_codes/qr_1", "POST /v1/payments/qr_codes/qr_1/close"

	if len(r.Fields()) != 2 || !r.Fields()[1].Secret || r.Fields()[0].Device {
		t.Fatalf("fields = %+v", r.Fields())
	}
	// Missing or wrong keys, other currencies.
	if _, err := r.Create(ctx, Account{Creds: map[string]string{"keyId": "x"}}, charge, "Kochi Mart", "Bill MAIN-12", closeBy); err == nil {
		t.Fatal("no secret")
	}
	if _, err := r.Create(ctx, Account{Creds: map[string]string{"keyId": "x", "keySecret": "y"}}, charge, "Kochi Mart", "Bill", closeBy); err == nil ||
		!strings.Contains(err.Error(), "Authentication failed") {
		t.Fatalf("wrong keys: %v", err)
	}
	usd := charge
	usd.Currency = "USD"
	if _, err := r.Create(ctx, a, usd, "Kochi Mart", "Bill", closeBy); err == nil {
		t.Fatal("USD taken")
	}

	reply[create] = `{"id":"qr_1","entity":"qr_code","image_url":"{srv}/i/abc","status":"active","payments_amount_received":0,"payments_count_received":0,"close_reason":null}`
	qr, err := r.Create(ctx, a, charge, "Kochi Mart", "Bill MAIN-12", closeBy)
	if err != nil || qr.Ref != "qr_1" || !strings.HasPrefix(qr.Image, "data:image/png;base64,iVBOR") || qr.URL != srv.URL+"/i/abc" {
		t.Fatalf("create: %+v %v", qr, err)
	}
	if got["type"] != "upi_qr" || got["name"] != "Kochi Mart" || got["usage"] != "single_use" || got["fixed_amount"] != true ||
		got["payment_amount"] != float64(11850) || got["description"] != "Bill MAIN-12" || got["close_by"] != float64(1900000000) ||
		got["notes"].(map[string]any)["pos_payment"] != charge.ID || got["notes"].(map[string]any)["bill"] != "MAIN-12" {
		t.Fatalf("create body = %v", got)
	}

	// A link that isn't a picture: no code for the till, and the one made is closed again.
	image = "<html><body>QR</body></html>"
	reply[cl] = `{"id":"qr_1","status":"closed","close_reason":"on_demand"}`
	calls = nil
	if _, err := r.Create(ctx, a, charge, "Kochi Mart", "Bill", closeBy); err == nil || !strings.Contains(err.Error(), "not a picture") {
		t.Fatalf("html image: %v", err)
	}
	if len(calls) != 3 || calls[2] != cl {
		t.Fatalf("calls = %v", calls)
	}
	// The provider's error message reaches the cashier.
	code[create] = 400
	reply[create] = `{"error":{"code":"BAD_REQUEST_ERROR","description":"The close by should be at least 15 minutes after current time"}}`
	if _, err := r.Create(ctx, a, charge, "Kochi Mart", "Bill", closeBy); err == nil || !strings.Contains(err.Error(), "at least 15 minutes") {
		t.Fatalf("refused: %v", err)
	}

	for _, c := range []struct{ body, want string }{
		{`{"id":"qr_1","status":"active","payments_amount_received":0}`, Pending},
		{`{"id":"qr_1","status":"active","payments_amount_received":11850,"payments_count_received":1}`, Succeeded},
		{`{"id":"qr_1","status":"closed","payments_amount_received":11850,"close_reason":"paid"}`, Succeeded},
		{`{"id":"qr_1","status":"closed","payments_amount_received":0,"close_reason":"paid"}`, Succeeded},
		{`{"id":"qr_1","status":"closed","payments_amount_received":0,"close_reason":"on_demand"}`, Cancelled},
		{`{"id":"qr_1","status":"closed","payments_amount_received":0,"close_reason":null}`, Failed},
		{`{"id":"qr_1","status":"closed","payments_amount_received":100,"close_reason":"expired"}`, Failed},
	} {
		reply[one] = c.body
		if st, msg, err := r.Status(ctx, a, charge, "qr_1"); err != nil || st != c.want || msg == "" {
			t.Fatalf("status %s = %q %q %v, want %s", c.body, st, msg, err, c.want)
		}
	}
	code[one] = 500
	if _, _, err := r.Status(ctx, a, charge, "qr_1"); err == nil {
		t.Fatal("HTTP 500 must be an error (ask again)")
	}
	code[one] = 0

	// Close: closed; paid in the meantime (in the reply, or refused and then read).
	if err := r.Close(ctx, a, charge, "qr_1"); err != nil {
		t.Fatalf("close: %v", err)
	}
	reply[cl] = `{"id":"qr_1","status":"closed","payments_amount_received":11850,"close_reason":"paid"}`
	if err := r.Close(ctx, a, charge, "qr_1"); !errors.Is(err, ErrQRPaid) {
		t.Fatalf("close paid: %v", err)
	}
	code[cl] = 400
	reply[cl] = `{"error":{"code":"BAD_REQUEST_ERROR","description":"The QR code is already closed"}}`
	reply[one] = `{"id":"qr_1","status":"closed","payments_amount_received":11850,"close_reason":"paid"}`
	if err := r.Close(ctx, a, charge, "qr_1"); !errors.Is(err, ErrQRPaid) {
		t.Fatalf("close refused, paid: %v", err)
	}
	reply[one] = `{"id":"qr_1","status":"closed","payments_amount_received":0,"close_reason":"on_demand"}`
	if err := r.Close(ctx, a, charge, "qr_1"); err != nil {
		t.Fatalf("close refused, closed already: %v", err)
	}
	reply[one] = `{"id":"qr_1","status":"active","payments_amount_received":0}`
	if err := r.Close(ctx, a, charge, "qr_1"); err == nil || errors.Is(err, ErrQRPaid) {
		t.Fatalf("close refused, still open: %v", err)
	}
}

func TestSandboxQR(t *testing.T) {
	s := &SandboxQR{}
	ctx := context.Background()
	soon := time.Now().Add(time.Minute)
	run := func(amount int64) (string, string) {
		c := Charge{ID: "c" + time.Now().Format("150405.000000000"), Amount: amount, Currency: "INR"}
		qr, err := s.Create(ctx, Account{}, c, "Shop", "Bill", soon)
		if err != nil || !strings.HasPrefix(qr.Image, "data:image/png;base64,") {
			t.Fatalf("create: %+v %v", qr, err)
		}
		st, _, err := s.Status(ctx, Account{}, c, qr.Ref)
		if err != nil {
			t.Fatal(err)
		}
		return qr.Ref, st
	}
	if _, st := run(11800); st != Succeeded {
		t.Fatalf("paid = %s", st)
	}
	if _, st := run(11813); st != Failed {
		t.Fatalf("expired = %s", st)
	}
	ref, st := run(11842)
	if st != Pending || s.Close(ctx, Account{}, Charge{}, ref) != nil {
		t.Fatalf("pending = %s", st)
	}
	if st, _, _ := s.Status(ctx, Account{}, Charge{}, ref); st != Cancelled {
		t.Fatalf("closed = %s", st)
	}
	ref, st = run(11877)
	if st != Pending || !errors.Is(s.Close(ctx, Account{}, Charge{}, ref), ErrQRPaid) {
		t.Fatalf("paid on close = %s", st)
	}
	if st, _, _ := s.Status(ctx, Account{}, Charge{}, ref); st != Succeeded {
		t.Fatalf("after close = %s", st)
	}
	if _, err := s.Create(ctx, Account{}, Charge{ID: "x", Amount: 100}, "", "", time.Now().Add(-time.Second)); err == nil {
		t.Fatal("closes in the past")
	}
}
