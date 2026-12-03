package apitest

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Offers by WhatsApp/SMS: marketing consent, segments, preview, idempotent create, background sending with a
// voucher per recipient, opt-out before sending, cancel.

type campaignResp struct {
	ID         string `json:"id"`
	Status     string `json:"status"`
	Recipients int    `json:"recipients"`
	Sent       int    `json:"sent"`
	Failed     int    `json:"failed"`
	Skipped    int    `json:"skipped"`
	List       []struct {
		CustomerID  string `json:"customerId"`
		Name        string `json:"name"`
		Status      string `json:"status"`
		VoucherCode string `json:"voucherCode"`
		Error       string `json:"error"`
	} `json:"recipientList"`
}

func TestCampaigns(t *testing.T) {
	g := setupGrowth(t)
	bid, sid, owner, manager, cashier := g.indianShop("IN", "")
	B := "/businesses/" + bid
	ist := time.FixedZone("IST", 19800)
	now := time.Now()
	birthday := time.Date(1990, now.In(ist).Month(), 1, 0, 0, 0, 0, time.UTC).Format("2006-01-02")

	var asha, ben, chitra struct {
		ID             string  `json:"id"`
		MarketingOptIn bool    `json:"marketingOptIn"`
		Birthday       *string `json:"birthday"`
	}
	g.must(201, cashier, "POST", B+"/customers", map[string]any{"name": "Asha", "phone": "9847012345", "marketingOptIn": true,
		"birthday": birthday}, &asha)
	if !asha.MarketingOptIn || asha.Birthday == nil || *asha.Birthday != birthday {
		t.Fatalf("asha = %+v", asha)
	}
	g.must(201, cashier, "POST", B+"/customers", map[string]any{"name": "Ben", "phone": "9847000001", "marketingOptIn": true}, &ben)
	// Bills only: no offers.
	g.must(201, cashier, "POST", B+"/customers", map[string]any{"name": "Chitra", "phone": "9847000002", "messageOptIn": true}, &chitra)
	if chitra.MarketingOptIn {
		t.Fatal("bills consent is not offers consent")
	}
	g.must(422, cashier, "POST", B+"/customers", map[string]any{"name": "Dev", "birthday": "14-05-1990"}, nil)
	// An edit from an older app (no marketingOptIn/birthday) keeps them.
	g.must(200, cashier, "PUT", B+"/customers/"+asha.ID, map[string]any{"name": "Asha", "phone": "9847012345"}, &asha)
	if !asha.MarketingOptIn || asha.Birthday == nil {
		t.Fatalf("kept = %+v", asha)
	}
	g.must(201, owner, "POST", B+"/customers/"+asha.ID+"/points/adjustments", map[string]any{"points": 50, "note": "welcome"}, nil)
	g.must(201, owner, "POST", B+"/customers/"+ben.ID+"/adjustments", map[string]any{"amount": 20000, "note": "opening balance"}, nil)
	g.docs.set(
		module.Document{Module: "docs", Kind: "invoice", ID: "d1", StoreID: sid, CustomerID: asha.ID, Date: now.AddDate(0, 0, -10), Total: 50000},
		module.Document{Module: "docs", Kind: "invoice", ID: "d2", StoreID: sid, CustomerID: ben.ID, Date: now.AddDate(0, 0, -100), Total: 90000},
		module.Document{Module: "docs", Kind: "credit_note", ID: "d3", StoreID: sid, CustomerID: ben.ID, Date: now.AddDate(0, 0, -99), Total: 80000},
	)

	body := "Hi {{name}}, {{points}} points and {{amount}} off with {{voucher}} at {{business}}!"
	preview := func(seg map[string]any) (int, string) {
		t.Helper()
		var p struct {
			Count   int
			Samples []struct{ Name, Body string }
		}
		g.must(200, owner, "POST", B+"/campaigns/preview", map[string]any{"body": body, "segment": seg, "voucherAmount": 10000}, &p)
		names := []string{}
		for _, s := range p.Samples {
			names = append(names, s.Name)
		}
		return p.Count, strings.Join(names, ",")
	}
	for _, c := range []struct {
		seg   map[string]any
		count int
		names string
	}{
		{map[string]any{}, 2, "Asha,Ben"},
		{map[string]any{"excludeDues": true}, 1, "Asha"},
		{map[string]any{"birthdayMonth": true}, 1, "Asha"},
		{map[string]any{"minPoints": 1}, 1, "Asha"},
		{map[string]any{"inactiveDays": 30}, 1, "Ben"},
		{map[string]any{"minSpend": 40000, "sinceDays": 30}, 1, "Asha"},
		{map[string]any{"minVisits": 1}, 2, "Asha,Ben"},
		{map[string]any{"minSpend": 20000}, 1, "Asha"}, // Ben's return brings his spend down
	} {
		if n, names := preview(c.seg); n != c.count || names != c.names {
			t.Errorf("segment %v = %d %s, want %d %s", c.seg, n, names, c.count, c.names)
		}
	}
	var p struct{ Samples []struct{ Body string } }
	g.must(200, owner, "POST", B+"/campaigns/preview", map[string]any{"body": body, "segment": map[string]any{"minPoints": 1},
		"voucherAmount": 10000}, &p)
	if len(p.Samples) != 1 || p.Samples[0].Body != "Hi Asha, 50 points and 100.00 INR off with ABCD-EFGH-JKLM at Kochi Mart!" {
		t.Fatalf("sample = %+v", p)
	}
	g.must(422, owner, "POST", B+"/campaigns/preview", map[string]any{"body": body, "segment": map[string]any{"inactiveDays": 500}}, nil)

	// Owners and admins only.
	for _, u := range []user{cashier, manager} {
		if got := g.do(u, "POST", B+"/campaigns/preview", map[string]any{"body": body}, nil); got != 403 {
			t.Fatalf("staff preview = %d", got)
		}
		if got := g.do(u, "GET", B+"/campaigns", nil, nil); got != 403 {
			t.Fatalf("staff list = %d", got)
		}
	}

	in := map[string]any{"clientId": uuid.NewString(), "name": "Diwali", "body": body, "segment": map[string]any{}, "voucherAmount": 10000,
		"voucherDays": 30}
	// Messages must be on.
	g.must(409, owner, "POST", B+"/campaigns", in, nil)
	g.must(200, owner, "PUT", B+"/settings/messaging", map[string]any{"enabled": true, "channel": "whatsapp"}, nil)
	g.must(422, owner, "POST", B+"/campaigns", map[string]any{"clientId": uuid.NewString(), "name": "Nobody", "body": body,
		"segment": map[string]any{"minPoints": 1000}}, nil)
	var c, again campaignResp
	g.must(201, owner, "POST", B+"/campaigns", in, &c)
	g.must(200, owner, "POST", B+"/campaigns", in, &again)
	if c.Status != "sending" || c.Recipients != 2 || again.ID != c.ID {
		t.Fatalf("campaign = %+v, again = %+v", c, again)
	}
	// Ben opts out before it goes out.
	g.must(200, cashier, "PUT", B+"/customers/"+ben.ID, map[string]any{"name": "Ben", "phone": "9847000001", "marketingOptIn": false}, nil)

	n, err := g.biz.ProcessCampaigns(context.Background(), 10)
	if err != nil || n != 2 {
		t.Fatalf("process = %d %v", n, err)
	}
	g.must(200, owner, "GET", B+"/campaigns/"+c.ID, nil, &c)
	if c.Status != "done" || c.Sent != 1 || c.Skipped != 1 || len(c.List) != 2 {
		t.Fatalf("after = %+v", c)
	}
	code := ""
	for _, r := range c.List {
		switch r.Name {
		case "Asha":
			if r.Status != "sent" || r.VoucherCode == "" {
				t.Fatalf("asha = %+v", r)
			}
			code = r.VoucherCode
		case "Ben":
			if r.Status != "skipped" || r.VoucherCode != "" || !strings.Contains(r.Error, "offers") {
				t.Fatalf("ben = %+v", r)
			}
		}
	}
	var v struct {
		Balance    int64
		CustomerID string
		Kind       string
	}
	g.must(200, cashier, "GET", B+"/vouchers/"+code, nil, &v)
	if v.Balance != 10000 || v.CustomerID != asha.ID || v.Kind != "gift" {
		t.Fatalf("voucher = %+v", v)
	}
	var log []struct{ Template, Body, Status string }
	g.must(200, owner, "GET", B+"/messages", nil, &log)
	if len(log) < 2 || log[0].Template != "offer" || !strings.Contains(log[0].Body+log[1].Body, "with "+code+" at Kochi Mart") {
		t.Fatalf("log = %+v", log)
	}
	var audit []struct{ Action string }
	g.must(200, owner, "GET", B+"/audit?action=core.campaign", nil, &audit)
	if len(audit) != 1 {
		t.Fatalf("audit = %+v", audit)
	}
	g.must(409, owner, "POST", B+"/campaigns/"+c.ID+"/cancel", nil, nil)

	// Cancel before sending: nothing goes out.
	var c2 campaignResp
	g.must(201, owner, "POST", B+"/campaigns", map[string]any{"clientId": uuid.NewString(), "name": "Birthday", "body": "Happy birthday {{name}}!",
		"segment": map[string]any{"birthdayMonth": true}}, &c2)
	g.must(200, owner, "POST", B+"/campaigns/"+c2.ID+"/cancel", nil, &c2)
	if n, err := g.biz.ProcessCampaigns(context.Background(), 10); err != nil || n != 0 {
		t.Fatalf("after cancel = %d %v", n, err)
	}
	g.must(200, owner, "GET", B+"/campaigns/"+c2.ID, nil, &c2)
	if c2.Status != "cancelled" || c2.Sent != 0 || c2.List[0].Status != "cancelled" {
		t.Fatalf("cancelled = %+v", c2)
	}
	var list []campaignResp
	g.must(200, owner, "GET", B+"/campaigns", nil, &list)
	if len(list) != 2 || list[0].ID != c2.ID {
		t.Fatalf("list = %+v", list)
	}
	g.must(404, owner, "GET", B+"/campaigns/"+uuid.NewString(), nil, nil)

	// A server that stopped mid-send leaves the recipient 'sending'. Nothing is sent again: with no message in the
	// log they are marked failed; with one, the log says how it went.
	ctx := context.Background()
	interrupted := func(name string, logged bool) campaignResp {
		t.Helper()
		var c campaignResp
		g.must(201, owner, "POST", B+"/campaigns", map[string]any{"clientId": uuid.NewString(), "name": name, "body": "Hello {{name}}",
			"segment": map[string]any{}}, &c)
		if c.Recipients != 1 {
			t.Fatalf("%s recipients = %+v", name, c)
		}
		if _, err := g.pool.Exec(ctx, `UPDATE campaign_recipients SET status = 'sending', updated_at = now() - interval '10 minutes'
			WHERE campaign_id = $1`, c.ID); err != nil {
			t.Fatal(err)
		}
		if logged {
			if _, err := g.pool.Exec(ctx, `INSERT INTO message_log (business_id, customer_id, channel, recipient, template, body, status,
				ref_module, ref_id) VALUES ($1, $2, 'whatsapp', '919847000000', 'offer', 'Hello Asha', 'sent', 'core', $3)`,
				bid, asha.ID, c.ID); err != nil {
				t.Fatal(err)
			}
		}
		var before, after int
		_ = g.pool.QueryRow(ctx, `SELECT count(*) FROM message_log`).Scan(&before)
		if n, err := g.biz.ProcessCampaigns(ctx, 10); err != nil || n != 0 {
			t.Fatalf("%s: process = %d %v", name, n, err)
		}
		_ = g.pool.QueryRow(ctx, `SELECT count(*) FROM message_log`).Scan(&after)
		if after != before {
			t.Fatalf("%s: sent again", name)
		}
		g.must(200, owner, "GET", B+"/campaigns/"+c.ID, nil, &c)
		return c
	}
	if c := interrupted("Lost", false); c.Status != "done" || c.Failed != 1 || c.Sent != 0 || c.List[0].Status != "failed" {
		t.Fatalf("interrupted, not logged = %+v", c)
	}
	if c := interrupted("Logged", true); c.Status != "done" || c.Sent != 1 || c.Failed != 0 || c.List[0].Status != "sent" {
		t.Fatalf("interrupted, logged = %+v", c)
	}
	// A recipient another server is sending right now is left alone, and the campaign isn't finished under it.
	var busy campaignResp
	g.must(201, owner, "POST", B+"/campaigns", map[string]any{"clientId": uuid.NewString(), "name": "Busy", "body": "Hello {{name}}",
		"segment": map[string]any{}}, &busy)
	if _, err := g.pool.Exec(ctx, `UPDATE campaign_recipients SET status = 'sending', updated_at = now() WHERE campaign_id = $1`, busy.ID); err != nil {
		t.Fatal(err)
	}
	if n, err := g.biz.ProcessCampaigns(ctx, 10); err != nil || n != 0 {
		t.Fatalf("busy: process = %d %v", n, err)
	}
	g.must(200, owner, "GET", B+"/campaigns/"+busy.ID, nil, &busy)
	if busy.Status != "sending" || busy.List[0].Status != "sending" {
		t.Fatalf("busy = %+v", busy)
	}
}
