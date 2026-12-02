package messaging

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRenderAndPhone(t *testing.T) {
	out, params := Render("Hi {{name}}, your bill {{ no }} is {{total}}. {{missing}}", map[string]string{"name": "Asha", "no": "A-1", "total": "₹118.00"})
	if out != "Hi Asha, your bill A-1 is ₹118.00." || len(params) != 4 || params[1] != "A-1" {
		t.Fatalf("%q %q", out, params)
	}
	for raw, want := range map[string]string{"098470 12345": "+919847012345", "+44 7700 900123": "+447700900123", "0044 7700": "+447700", "": ""} {
		if got := Phone(raw, "IN"); got != want {
			t.Errorf("Phone(%q) = %q", raw, got)
		}
	}
	if Phone("12345", "XX") != "" {
		t.Error("unknown country")
	}
}

func TestProviders(t *testing.T) {
	var got map[string]any
	var form string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/PNID/messages" {
			_ = json.NewDecoder(r.Body).Decode(&got)
			_, _ = w.Write([]byte(`{"messages":[{"id":"wamid.1"}]}`))
			return
		}
		_ = r.ParseForm()
		form = r.Form.Get("Body")
		_, _ = w.Write([]byte(`{"sid":"SM1"}`))
	}))
	defer srv.Close()
	ctx := context.Background()
	id, err := WhatsApp{BaseURL: srv.URL, PhoneNumberID: "PNID", Token: "t"}.Send(ctx, Message{To: "+919847012345", Template: "bill", Params: []string{"A-1"}})
	if err != nil || id != "wamid.1" || got["to"] != "919847012345" || got["type"] != "template" {
		t.Fatalf("%s %v %v", id, err, got)
	}
	id, err = SMS{BaseURL: srv.URL, AccountSID: "AC1"}.Send(ctx, Message{To: "+1555", Body: "hello"})
	if err != nil || id != "SM1" || form != "hello" {
		t.Fatalf("%s %v %q", id, err, form)
	}
	var l Log
	if _, err := l.Send(ctx, Message{}); err != ErrNoRecipient {
		t.Fatal(err)
	}
}
