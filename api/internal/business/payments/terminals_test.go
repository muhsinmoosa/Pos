package payments

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fake answers each path with the reply the test sets and records the last request body per path.
type fake struct {
	replies map[string]string
	codes   map[string]int
	got     map[string]map[string]any
}

func newFake(t *testing.T) (*fake, *httptest.Server) {
	f := &fake{replies: map[string]string{}, codes: map[string]int{}, got: map[string]map[string]any{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("%s %s content-type %q", r.Method, r.URL.Path, r.Header.Get("Content-Type"))
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("body: %v", err)
		}
		f.got[r.URL.Path] = body
		if c := f.codes[r.URL.Path]; c != 0 {
			w.WriteHeader(c)
		}
		_, _ = w.Write([]byte(f.replies[r.URL.Path]))
	}))
	t.Cleanup(srv.Close)
	return f, srv
}

var charge = Charge{ID: "0b6f3c1e-1111-2222-3333-444455556666", Amount: 11850, Currency: "INR", Ref: "MAIN-12"}

func TestPineLabs(t *testing.T) {
	f, srv := newFake(t)
	p := PineLabs{BaseURL: srv.URL + "/"}
	a := Account{Creds: map[string]string{"merchantId": "29610", "securityToken": "tok"},
		Device: map[string]string{"storeId": "1221258", "clientId": "1013483"}}
	ctx := context.Background()
	const up, st, cn = pinePath + "UploadBilledTransaction", pinePath + "GetCloudBasedTxnStatus", pinePath + "CancelTransaction"

	f.replies[up] = `{"ResponseCode":0,"ResponseMessage":"APPROVED","PlutusTransactionReferenceID":501}`
	ref, err := p.Start(ctx, a, charge)
	if err != nil || ref != "501" {
		t.Fatalf("start: %q %v", ref, err)
	}
	b := f.got[up]
	if b["MerchantID"] != float64(29610) || b["SecurityToken"] != "tok" || b["StoreId"] != float64(1221258) ||
		b["ClientId"] != float64(1013483) || b["Amount"] != float64(11850) || b["TransactionNumber"] != "MAIN-12-0b6f3c1e" ||
		b["AllowedPaymentMode"] != "1" || b["SequenceNumber"] != float64(1) {
		t.Fatalf("upload body = %v", b)
	}

	for reply, want := range map[string]string{
		`{"ResponseCode":0,"ResponseMessage":"TXN APPROVED"}`:    Succeeded,
		`{"ResponseCode":1001,"ResponseMessage":"TXN UPLOADED"}`: Pending,
		`{"ResponseCode":1,"ResponseMessage":"TXN DECLINED"}`:    Failed,
		`{"ResponseCode":1008,"ResponseMessage":"TXN VOIDED"}`:   Cancelled,
		`{"ResponseCode":1,"ResponseMessage":"TXN EXPIRED"}`:     Failed,
	} {
		f.replies[st] = reply
		got, msg, err := p.Status(ctx, a, charge, ref)
		if err != nil || got != want {
			t.Errorf("%s → %s %q %v, want %s", reply, got, msg, err, want)
		}
		if strings.Contains(reply, "EXPIRED") && msg != "Timed out on the terminal" {
			t.Errorf("timeout message %q", msg)
		}
	}
	if f.got[st]["PlutusTransactionReferenceID"] != float64(501) {
		t.Fatalf("status body = %v", f.got[st])
	}
	// A request error is "ask again", not a decline.
	f.replies[st] = `{"ResponseCode":1,"ResponseMessage":"INVALID PLUTUS TXN REF ID"}`
	if _, _, err := p.Status(ctx, a, charge, ref); err == nil {
		t.Fatal("invalid reference should be an error")
	}

	f.replies[cn] = `{"ResponseCode":0,"ResponseMessage":"APPROVED"}`
	if err := p.Cancel(ctx, a, charge, ref); err != nil || f.got[cn]["Amount"] != float64(11850) {
		t.Fatalf("cancel: %v %v", err, f.got[cn])
	}

	// Errors: refused upload, HTTP failure, missing settings, wrong currency.
	f.replies[up] = `{"ResponseCode":1,"ResponseMessage":"INVALID SOURCE IMEI/DEVICE"}`
	if _, err := p.Start(ctx, a, charge); err == nil || !strings.Contains(err.Error(), "INVALID SOURCE") {
		t.Fatalf("refused: %v", err)
	}
	f.codes[up] = 500
	if _, err := p.Start(ctx, a, charge); err == nil || !strings.Contains(err.Error(), "HTTP 500") {
		t.Fatalf("http 500: %v", err)
	}
	if _, err := p.Start(ctx, Account{Creds: a.Creds}, charge); err == nil {
		t.Fatal("missing device fields")
	}
	usd := charge
	usd.Currency = "USD"
	if _, err := p.Start(ctx, a, usd); err == nil {
		t.Fatal("USD on Pine Labs")
	}
}

func TestEzetap(t *testing.T) {
	f, srv := newFake(t)
	e := Ezetap{BaseURL: srv.URL}
	a := Account{Creds: map[string]string{"username": "9999911111", "appKey": "key"}, Device: map[string]string{"deviceId": "1491001234"}}
	ctx := context.Background()
	const pay, st, cn = "/api/3.0/p2padapter/pay", "/api/3.0/p2padapter/status", "/api/3.0/p2padapter/cancel"

	f.replies[pay] = `{"success":true,"p2pRequestId":"220101083215123E010001","messageCode":"P2P_DEVICE_RECEIVED"}`
	ref, err := e.Start(ctx, a, charge)
	if err != nil || ref != "220101083215123E010001" {
		t.Fatalf("start: %q %v", ref, err)
	}
	b := f.got[pay]
	push, _ := b["pushTo"].(map[string]any)
	if b["username"] != "9999911111" || b["appKey"] != "key" || b["amount"] != "118.50" || b["externalRefNumber"] != "MAIN-12-0b6f3c1e" ||
		b["mode"] != "CARD" || push["deviceId"] != "1491001234|ezetap_android" {
		t.Fatalf("pay body = %v", b)
	}

	for reply, want := range map[string]string{
		`{"success":true,"messageCode":"P2P_DEVICE_TXN_DONE","status":"AUTHORIZED"}`: Succeeded,
		`{"success":true,"messageCode":"P2P_STATUS_QUEUED"}`:                         Pending,
		`{"success":true,"messageCode":"P2P_DEVICE_RECEIVED"}`:                       Pending,
		`{"success":true,"messageCode":"P2P_DEVICE_TXN_DONE","status":"FAILED"}`:     Failed,
		`{"success":true,"messageCode":"P2P_DEVICE_CANCELED"}`:                       Cancelled,
		`{"success":true,"messageCode":"P2P_STATUS_IN_EXPIRED"}`:                     Failed,
	} {
		f.replies[st] = reply
		if got, _, err := e.Status(ctx, a, charge, ref); err != nil || got != want {
			t.Errorf("%s → %s %v, want %s", reply, got, err, want)
		}
	}
	if f.got[st]["origP2pRequestId"] != ref {
		t.Fatalf("status body = %v", f.got[st])
	}
	f.replies[st] = `{"success":false,"errorCode":"EZETAP_0000001","errorMessage":"Invalid credentials"}`
	if _, _, err := e.Status(ctx, a, charge, ref); err == nil {
		t.Fatal("refused status should be an error")
	}

	f.replies[cn] = `{"success":true}`
	if err := e.Cancel(ctx, a, charge, ref); err != nil || f.got[cn]["origP2pRequestId"] != ref {
		t.Fatalf("cancel: %v %v", err, f.got[cn])
	}
	f.replies[pay] = `{"success":false,"errorCode":"EZETAP_0000117","errorMessage":"Device not found"}`
	if _, err := e.Start(ctx, a, charge); err == nil || !strings.Contains(err.Error(), "Device not found (EZETAP_0000117)") {
		t.Fatalf("refused: %v", err)
	}
	f.replies[pay] = `not json`
	if _, err := e.Start(ctx, a, charge); err == nil {
		t.Fatal("unreadable reply")
	}
}

func TestSealer(t *testing.T) {
	s, _ := NewSealer("k1")
	sealed, err := s.Seal(map[string]string{"appKey": "secret"})
	if err != nil || strings.Contains(string(sealed), "secret") {
		t.Fatalf("seal: %v", err)
	}
	if m, err := s.Open(sealed); err != nil || m["appKey"] != "secret" {
		t.Fatalf("open: %v %v", m, err)
	}
	other, _ := NewSealer("k2")
	if _, err := other.Open(sealed); err == nil {
		t.Fatal("other key opened it")
	}
}
