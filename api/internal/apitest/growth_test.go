package apitest

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/httpapi"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/modules"
	"github.com/muhsinmoosa/pos/api/internal/tax"
	"github.com/muhsinmoosa/pos/api/internal/testdb"
	"github.com/muhsinmoosa/pos/api/internal/users"
)

// Growth features: settings, loyalty, vouchers, messages, e-invoices, accounting export, UPI/card payments.
// Module helpers (EarnPoints, RedeemVoucher, UsePaymentIntent…) are called on the service directly, the way
// modules call them inside their transactions; "docs" is a stand-in module whose documents the tests set.

// docsModule is a module with no routes or tables that reports the documents the test gives it.
type docsModule struct {
	mu   sync.Mutex
	docs []module.Document
}

func (m *docsModule) Info() module.Info {
	return module.Info{ID: "docs", Name: "Docs", Description: "test documents", Roles: []module.Role{}, Limits: []module.Limit{}}
}
func (m *docsModule) Migrations() fs.FS      { return nil }
func (m *docsModule) FGA() string            { return "" }
func (m *docsModule) Routes(r module.Routes) {}
func (m *docsModule) Usage(context.Context, module.Querier, string) (map[string]int, error) {
	return map[string]int{}, nil
}
func (m *docsModule) Wire(*pgxpool.Pool, *business.Service) {}

func (m *docsModule) set(d ...module.Document) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.docs = d
}

func (m *docsModule) Documents(_ context.Context, _ module.Querier, f module.ReportFilter) ([]module.Document, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []module.Document
	for _, d := range m.docs {
		if !d.Date.Before(f.From) && d.Date.Before(f.To) && (len(f.StoreIDs) == 0 || f.StoreIDs[0] == d.StoreID) {
			out = append(out, d)
		}
	}
	return out, nil
}

type growthEnv struct {
	*env
	biz  *business.Service
	pool *pgxpool.Pool
	docs *docsModule
}

// setupGrowth is setup plus the "docs" module and direct access to the service.
func setupGrowth(t *testing.T) *growthEnv {
	gin.SetMode(gin.TestMode)
	gin.DefaultWriter = io.Discard
	docs := &docsModule{}
	mods := append(modules.Available(testSettings), docs)
	reg, err := modules.Registry(mods)
	if err != nil {
		t.Fatal(err)
	}
	pool := testdb.Open(t, modules.Migrations(mods)...)
	files, _ := modules.Model(mods)
	model, err := authz.BuildModel(files...)
	if err != nil {
		t.Fatal(err)
	}
	mem := authz.NewMemory(model)
	biz := business.NewService(pool, mem, authz.NewOutbox(pool, mem), reg)
	modules.Wire(mods, pool, biz)
	r := httpapi.NewRouter(httpapi.Deps{Auth: headerAuth{}, Users: users.NewStore(pool), Authz: mem,
		Features: []httpapi.Feature{business.NewHandlers(biz, mem)}, Modules: reg, Pool: pool})
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	return &growthEnv{env: &env{t: t, srv: srv, mods: mods}, biz: biz, pool: pool, docs: docs}
}

// tx runs f in a transaction, like a module's sale.
func (g *growthEnv) tx(f func(tx pgx.Tx) error) error {
	return pgx.BeginFunc(context.Background(), g.pool, f)
}

// indianShop: an Indian business with a GSTIN, the docs module on, an owner, a manager (PIN 4321) and a cashier.
func (g *growthEnv) indianShop(country, taxID string) (bid, sid string, owner, manager, cashier user) {
	owner, manager, cashier = newUser("owner"), newUser("manager"), newUser("cashier")
	var b struct{ ID string }
	g.must(201, owner, "POST", "/businesses", map[string]any{"name": "Kochi Mart", "storeName": "Main", "country": country,
		"timezone": "Asia/Kolkata", "modules": []string{"retail", "docs"}}, &b)
	var stores []storeResp
	g.must(200, owner, "GET", "/businesses/"+b.ID+"/stores", nil, &stores)
	label := map[string]string{"IN": "GSTIN", "SA": "VAT No"}[country]
	g.must(200, owner, "PUT", "/businesses/"+b.ID, map[string]any{"name": "Kochi Mart", "pricesIncludeTax": true, "country": country,
		"taxIdLabel": label, "legalName": "Kochi Mart LLP", "taxId": taxID, "address": "MG Road, Kochi 682016"}, nil)
	for _, u := range []user{manager, cashier} {
		g.must(200, u, "GET", "/me", nil, nil)
	}
	g.must(201, owner, "POST", "/stores/"+stores[0].ID+"/members", map[string]any{"email": manager.email, "role": "manager"}, nil)
	g.must(201, owner, "POST", "/stores/"+stores[0].ID+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	g.must(204, manager, "PUT", "/businesses/"+b.ID+"/pin", map[string]any{"pin": "4321"}, nil)
	return b.ID, stores[0].ID, owner, manager, cashier
}

func TestGrowthSettings(t *testing.T) {
	g := setupGrowth(t)
	bid, _, owner, _, cashier := g.indianShop("IN", "")
	var s struct {
		Loyalty struct {
			Enabled       bool
			SpendPerPoint int64
		}
		Available struct {
			Channels          []string
			Terminals         []string
			EInvoiceProviders []string
			EInvoiceKind      string
		}
	}
	g.must(200, cashier, "GET", "/businesses/"+bid+"/settings", nil, &s)
	if s.Loyalty.Enabled || s.Loyalty.SpendPerPoint != 10000 || s.Available.EInvoiceKind != "in_irn" ||
		len(s.Available.Channels) != 2 || s.Available.Terminals[0] != "sandbox" || s.Available.EInvoiceProviders[0] != "sandbox" {
		t.Fatalf("defaults = %+v", s)
	}
	loyalty := map[string]any{"enabled": true, "spendPerPoint": 10000, "pointValue": 100, "minRedeem": 1, "expiryDays": 30}
	if got := g.do(cashier, "PUT", "/businesses/"+bid+"/settings/loyalty", loyalty, nil); got != 403 {
		t.Fatalf("cashier changes settings: %d", got)
	}
	var er errResp
	if got := g.do(owner, "PUT", "/businesses/"+bid+"/settings/loyalty", map[string]any{"enabled": true}, &er); got != 422 || er.Field != "spendPerPoint" {
		t.Fatalf("bad loyalty: %d %+v", got, er)
	}
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/loyalty", loyalty, &s)
	if !s.Loyalty.Enabled {
		t.Fatalf("saved = %+v", s)
	}
	if got := g.do(owner, "PUT", "/businesses/"+bid+"/settings/payments", map[string]any{"upiVpa": "not a vpa"}, &er); got != 422 || er.Field != "upiVpa" {
		t.Fatalf("bad VPA: %d %+v", got, er)
	}
	if got := g.do(owner, "PUT", "/businesses/"+bid+"/settings/accounting", map[string]any{"ledgers": map[string]string{"nope": "x"}}, nil); got != 422 {
		t.Fatalf("bad ledger role: %d", got)
	}
	if got := g.do(owner, "PUT", "/businesses/"+bid+"/settings/whatever", map[string]any{}, nil); got != 404 {
		t.Fatalf("unknown section: %d", got)
	}
}

func TestLoyaltyPoints(t *testing.T) {
	g := setupGrowth(t)
	ctx := context.Background()
	bid, sid, owner, _, cashier := g.indianShop("IN", "")
	var cu customerResp
	g.must(201, cashier, "POST", "/businesses/"+bid+"/customers", map[string]any{"name": "Asha", "phone": "9847012345"}, &cu)
	e := business.PointsEntry{StoreID: sid, RefModule: "retail", RefID: "sale-1", RefNo: "MAIN-1"}

	// Off: nothing earned, and points can't pay.
	if err := g.tx(func(tx pgx.Tx) error {
		n, err := g.biz.EarnPoints(ctx, tx, bid, cu.ID, 50000, e)
		if n != 0 {
			t.Errorf("earned %d while off", n)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/loyalty",
		map[string]any{"enabled": true, "spendPerPoint": 10000, "pointValue": 100, "minRedeem": 2, "expiryDays": 30}, nil)

	// ₹550 spent → 5 points; pay ₹3 with 3 points; too many → 409; not whole points → 422.
	err := g.tx(func(tx pgx.Tx) error {
		if n, err := g.biz.EarnPoints(ctx, tx, bid, cu.ID, 55000, e); err != nil || n != 5 {
			t.Errorf("earn = %d %v", n, err)
		}
		e2 := e
		e2.RefID = "sale-2"
		if n, err := g.biz.RedeemPoints(ctx, tx, bid, cu.ID, 300, e2); err != nil || n != 3 {
			t.Errorf("redeem = %d %v", n, err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	err = g.tx(func(tx pgx.Tx) error {
		_, err := g.biz.RedeemPoints(ctx, tx, bid, cu.ID, 500, e)
		return err
	})
	var conflict *apperr.Conflict
	if !errorsAs(err, &conflict) || conflict.Field != "points" {
		t.Fatalf("over-redeem: %v", err)
	}
	err = g.tx(func(tx pgx.Tx) error { _, err := g.biz.RedeemPoints(ctx, tx, bid, cu.ID, 150, e); return err })
	if !isInvalidField(err, "amount") {
		t.Fatalf("half a point: %v", err)
	}
	err = g.tx(func(tx pgx.Tx) error { _, err := g.biz.RedeemPoints(ctx, tx, bid, cu.ID, 100, e); return err })
	if !isInvalidField(err, "amount") {
		t.Fatalf("under the minimum: %v", err)
	}
	// Refunding half of sale-1 takes back 2 of its 5 points; refunding sale-2's points payment gives 3 back.
	err = g.tx(func(tx pgx.Tx) error {
		if err := g.biz.RefundPoints(ctx, tx, bid, cu.ID, business.PointsRefund{OrigRefID: "sale-1", Spend: 27500,
			PointsEntry: business.PointsEntry{RefModule: "retail", RefID: "refund-1"}}); err != nil {
			return err
		}
		return g.biz.RefundPoints(ctx, tx, bid, cu.ID, business.PointsRefund{OrigRefID: "sale-2", Redeemed: 300,
			PointsEntry: business.PointsEntry{RefModule: "retail", RefID: "refund-2"}})
	})
	if err != nil {
		t.Fatal(err)
	}
	var pts struct {
		Points  int64
		Entries []struct {
			Kind   string
			Points int64
		}
	}
	g.must(200, cashier, "GET", "/businesses/"+bid+"/customers/"+cu.ID+"/points", nil, &pts)
	if pts.Points != 3 || len(pts.Entries) != 4 {
		t.Fatalf("points = %+v", pts)
	}
	// Lapsed lots expire the next time the points are looked at.
	if _, err := g.pool.Exec(ctx, `UPDATE loyalty_ledger SET expires_at = now() - interval '1 day' WHERE ref_id = 'refund-2'`); err != nil {
		t.Fatal(err)
	}
	g.must(200, cashier, "GET", "/businesses/"+bid+"/customers/"+cu.ID+"/points", nil, &pts)
	if pts.Points != 0 || pts.Entries[0].Kind != "expire" || pts.Entries[0].Points != -3 {
		t.Fatalf("after expiry = %+v", pts)
	}
	// Owners adjust (audited); staff can't.
	if got := g.do(cashier, "POST", "/businesses/"+bid+"/customers/"+cu.ID+"/points/adjustments", map[string]any{"points": 10, "note": "x"}, nil); got != 403 {
		t.Fatalf("cashier adjusts: %d", got)
	}
	g.must(201, owner, "POST", "/businesses/"+bid+"/customers/"+cu.ID+"/points/adjustments", map[string]any{"points": 10, "note": "Welcome"}, &pts)
	var c2 struct{ Points int64 }
	g.must(200, cashier, "GET", "/businesses/"+bid+"/customers/"+cu.ID, nil, &c2)
	if pts.Points != 10 || c2.Points != 10 {
		t.Fatalf("adjusted = %d / %d", pts.Points, c2.Points)
	}
}

func TestVouchers(t *testing.T) {
	g := setupGrowth(t)
	ctx := context.Background()
	bid, sid, owner, _, cashier := g.indianShop("IN", "")
	base := "/businesses/" + bid + "/vouchers"
	var sh struct{ ID string }
	g.must(201, cashier, "POST", "/stores/"+sid+"/shifts", map[string]any{"openingFloat": 0}, &sh)

	// Sold: the money lands in the shift as vouchers, not sales.
	var v struct {
		Code    string
		Balance int64
		Sold    bool
		Kind    string
	}
	g.must(201, cashier, "POST", base, map[string]any{"storeId": sid, "amount": 100000, "sold": true, "method": "cash", "validDays": 365}, &v)
	if len(v.Code) != 14 || v.Balance != 100000 || !v.Sold || v.Kind != "gift" {
		t.Fatalf("voucher = %+v", v)
	}
	var x struct {
		Sales, Vouchers, CashExpected int64
	}
	g.must(200, cashier, "GET", "/stores/"+sid+"/shifts/"+sh.ID, nil, &x)
	if x.Sales != 0 || x.Vouchers != 100000 || x.CashExpected != 100000 {
		t.Fatalf("shift = %+v", x)
	}
	// Given away: needs a manager.
	free := map[string]any{"storeId": sid, "amount": 5000, "code": "sorry-0001", "note": "Late order"}
	if got := g.do(cashier, "POST", base, free, nil); got != 403 {
		t.Fatalf("cashier gives a voucher: %d", got)
	}
	free["approvalPin"] = "4321"
	var gift struct{ Code string }
	g.must(201, cashier, "POST", base, free, &gift)
	if gift.Code != "SORRY-0001" {
		t.Fatalf("code = %q", gift.Code)
	}
	if got := g.do(cashier, "POST", base, free, nil); got != 409 {
		t.Fatalf("same code twice: %d", got)
	}
	// Spent like money, by a module.
	use := business.VoucherUse{StoreID: sid, RefModule: "retail", RefID: "sale-9"}
	if err := g.tx(func(tx pgx.Tx) error {
		_, err := g.biz.RedeemVoucher(ctx, tx, bid, strings.ToLower(v.Code), 60000, use)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	err := g.tx(func(tx pgx.Tx) error { _, err := g.biz.RedeemVoucher(ctx, tx, bid, v.Code, 50000, use); return err })
	var conflict *apperr.Conflict
	if !errorsAs(err, &conflict) || conflict.Field != "voucherCode" {
		t.Fatalf("over balance: %v", err)
	}
	if err := g.tx(func(tx pgx.Tx) error { _, err := g.biz.RedeemVoucher(ctx, tx, bid, "NOPE-NOPE", 1, use); return err }); !isInvalidField(err, "voucherCode") {
		t.Fatalf("unknown code: %v", err)
	}
	// Store credit for a return, then the balance check at the till.
	var credit business.Voucher
	if err := g.tx(func(tx pgx.Tx) error {
		var err error
		credit, err = g.biz.IssueStoreCredit(ctx, tx, bid, 2500, business.StoreCredit{VoucherUse: business.VoucherUse{StoreID: sid, RefModule: "retail", RefID: "refund-3"}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	g.must(200, cashier, "GET", base+"/"+v.Code, nil, &v)
	if v.Balance != 40000 || credit.Kind != "store_credit" || credit.Balance != 2500 {
		t.Fatalf("balances = %+v %+v", v, credit)
	}
	var list []struct{ Code string }
	g.must(200, cashier, "GET", base+"?active=true", nil, &list)
	if len(list) != 3 {
		t.Fatalf("list = %+v", list)
	}
	// Owners cancel one (audited); it can't be spent any more.
	if got := g.do(cashier, "POST", base+"/"+gift.Code+"/void", map[string]any{"reason": "x"}, nil); got != 403 {
		t.Fatalf("cashier voids: %d", got)
	}
	g.must(200, owner, "POST", base+"/"+gift.Code+"/void", map[string]any{"reason": "Issued by mistake"}, nil)
	err = g.tx(func(tx pgx.Tx) error { _, err := g.biz.RedeemVoucher(ctx, tx, bid, gift.Code, 1, use); return err })
	if !errorsAs(err, &conflict) {
		t.Fatalf("void voucher spent: %v", err)
	}
	var audit []struct{ Action string }
	g.must(200, owner, "GET", "/businesses/"+bid+"/audit?action=voucher.", nil, &audit)
	if len(audit) != 2 {
		t.Fatalf("audit = %+v", audit)
	}
}

func TestMessages(t *testing.T) {
	g := setupGrowth(t)
	bid, sid, owner, _, cashier := g.indianShop("IN", "")
	var cu customerResp
	g.must(201, cashier, "POST", "/businesses/"+bid+"/customers", map[string]any{"name": "Asha", "phone": "09847012345"}, &cu)
	bill := map[string]any{"customerId": cu.ID, "refModule": "retail", "refId": "s1", "refNo": "MAIN-7", "total": 11850}
	var m struct {
		Status, Error, Recipient, Body string
	}
	// Off: skipped and logged.
	g.must(201, cashier, "POST", "/stores/"+sid+"/messages/receipt", bill, &m)
	if m.Status != "skipped" {
		t.Fatalf("off = %+v", m)
	}
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/messaging", map[string]any{"enabled": true, "channel": "whatsapp", "autoReceipt": true}, nil)
	g.must(201, cashier, "POST", "/stores/"+sid+"/messages/receipt", bill, &m)
	if m.Status != "skipped" || !strings.Contains(m.Error, "agreed") {
		t.Fatalf("no opt-in = %+v", m)
	}
	// The customer asks for it at the counter.
	bill["requested"] = true
	g.must(201, cashier, "POST", "/stores/"+sid+"/messages/receipt", bill, &m)
	if m.Status != "sent" || m.Recipient != "+919847012345" || !strings.Contains(m.Body, "MAIN-7: 118.50 INR") || !strings.Contains(m.Body, "Asha") {
		t.Fatalf("sent = %+v", m)
	}
	// Automatic bills go to opted-in customers only.
	rec, err := g.biz.SendReceipt(context.Background(), business.ReceiptMessage{StoreID: sid, CustomerID: cu.ID, RefNo: "MAIN-8", Total: 100, Auto: true})
	if err != nil || rec.Status != "skipped" {
		t.Fatalf("auto without opt-in: %+v %v", rec, err)
	}
	g.must(200, cashier, "PUT", "/businesses/"+bid+"/customers/"+cu.ID, map[string]any{"name": "Asha", "phone": "09847012345", "messageOptIn": true}, nil)
	rec, err = g.biz.SendReceipt(context.Background(), business.ReceiptMessage{StoreID: sid, CustomerID: cu.ID, RefNo: "MAIN-8", Total: 100, Auto: true})
	if err != nil || rec.Status != "sent" {
		t.Fatalf("auto: %+v %v", rec, err)
	}
	// A custom template, and a dues reminder.
	var tpl struct {
		Body   string
		Custom bool
	}
	g.must(200, owner, "PUT", "/businesses/"+bid+"/message-templates/dues_reminder/whatsapp", map[string]any{"body": "{{name}} owes {{balance}}",
		"providerTemplate": "dues_v1"}, &tpl)
	if !tpl.Custom {
		t.Fatalf("template = %+v", tpl)
	}
	if got := g.do(owner, "POST", "/businesses/"+bid+"/customers/"+cu.ID+"/messages/dues", nil, nil); got != 422 {
		t.Fatalf("reminder with nothing owed: %d", got)
	}
	g.must(201, owner, "POST", "/businesses/"+bid+"/customers/"+cu.ID+"/adjustments", map[string]any{"amount": 25000, "note": "opening"}, nil)
	g.must(201, owner, "POST", "/businesses/"+bid+"/customers/"+cu.ID+"/messages/dues", nil, &m)
	if m.Status != "sent" || m.Body != "Asha owes 250.00 INR" {
		t.Fatalf("reminder = %+v", m)
	}
	var log []struct{ Status string }
	g.must(200, owner, "GET", "/businesses/"+bid+"/messages", nil, &log)
	if len(log) != 6 {
		t.Fatalf("log = %+v", log)
	}
	if got := g.do(cashier, "GET", "/businesses/"+bid+"/messages", nil, nil); got != 403 {
		t.Fatalf("cashier reads the log: %d", got)
	}
}

func testDoc(sid, id, no, customerTaxID string, at time.Time) module.Document {
	gst := []tax.Amount{{Name: "CGST", RateBps: 900, Amount: 900}, {Name: "SGST", RateBps: 900, Amount: 900}}
	return module.Document{Module: "docs", Kind: "invoice", ID: id, StoreID: sid, No: no, Date: at, Channel: "counter",
		CustomerName: "Hotel Blue", CustomerTaxID: customerTaxID, PlaceOfSupply: "32", SellerRegion: "32", Total: 11800,
		Lines:    []module.DocLine{{ItemID: "i1", Name: "Rice", TaxCode: "1006", Unit: "kg", QtyMilli: 5000, Taxable: 10000, Tax: 1800, Total: 11800, Components: gst}},
		Payments: []module.DocPayment{{Method: "upi", Amount: 11800}}}
}

func TestEInvoices(t *testing.T) {
	g := setupGrowth(t)
	bid, sid, owner, _, cashier := g.indianShop("IN", "32ABCDE1234F1Z5")
	now := time.Now()
	g.docs.set(testDoc(sid, "d1", "MAIN-1", "32AAACB1234C1Z2", now), testDoc(sid, "d2", "MAIN-2", "", now))
	body := map[string]any{"module": "docs", "documentId": "d1"}
	var er errResp
	if got := g.do(cashier, "POST", "/stores/"+sid+"/einvoices", body, &er); got != 422 {
		t.Fatalf("e-invoicing off: %d", got)
	}
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/einvoice", map[string]any{"enabled": true, "provider": "sandbox", "ewayBill": true}, nil)
	var e struct {
		ID         int64
		Kind       string
		Status     string
		IRN        string
		SignedQR   string `json:"signedQr"`
		EWayBillNo string
	}
	g.must(201, cashier, "POST", "/stores/"+sid+"/einvoices", body, &e)
	if e.Kind != "in_irn" || e.Status != "generated" || len(e.IRN) != 64 || e.SignedQR == "" {
		t.Fatalf("irn = %+v", e)
	}
	// Again: the same one.
	var again struct{ ID int64 }
	g.must(201, cashier, "POST", "/stores/"+sid+"/einvoices", body, &again)
	if again.ID != e.ID {
		t.Fatalf("not idempotent: %d %d", again.ID, e.ID)
	}
	// B2C needs none; an unknown document is 404.
	if got := g.do(cashier, "POST", "/stores/"+sid+"/einvoices", map[string]any{"module": "docs", "documentId": "d2"}, &er); got != 422 {
		t.Fatalf("B2C: %d", got)
	}
	if got := g.do(cashier, "POST", "/stores/"+sid+"/einvoices", map[string]any{"module": "docs", "documentId": "zz"}, nil); got != 404 {
		t.Fatalf("unknown doc: %d", got)
	}
	path := "/businesses/" + bid + "/einvoices/" + itoa(e.ID)
	g.must(200, cashier, "POST", path+"/eway-bill", map[string]any{"distanceKm": 120, "vehicleNo": "KL07AB1234"}, &e)
	if e.EWayBillNo == "" {
		t.Fatalf("e-way bill = %+v", e)
	}
	if got := g.do(cashier, "POST", path+"/cancel", map[string]any{"reason": "x"}, nil); got != 403 {
		t.Fatalf("cashier cancels: %d", got)
	}
	g.must(200, owner, "POST", path+"/cancel", map[string]any{"reason": "Wrong buyer"}, &e)
	var list []struct{ Status string }
	g.must(200, owner, "GET", "/businesses/"+bid+"/einvoices?module=docs&documentId=d1", nil, &list)
	if len(list) != 1 || list[0].Status != "cancelled" {
		t.Fatalf("list = %+v", list)
	}
}

func TestZatcaQR(t *testing.T) {
	g := setupGrowth(t)
	bid, sid, owner, _, cashier := g.indianShop("SA", "310122393500003")
	g.docs.set(testDoc(sid, "d1", "MAIN-1", "", time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)))
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/einvoice", map[string]any{"enabled": true}, nil)
	var e struct {
		Kind     string
		SignedQR string `json:"signedQr"`
	}
	g.must(201, cashier, "POST", "/stores/"+sid+"/einvoices", map[string]any{"module": "docs", "documentId": "d1", "date": "2026-12-01"}, &e)
	raw, _ := base64.StdEncoding.DecodeString(e.SignedQR)
	if e.Kind != "sa_zatca" || !strings.Contains(string(raw), "Kochi Mart LLP") || !strings.Contains(string(raw), "2026-12-01T09:00:00Z") ||
		!strings.Contains(string(raw), "118.00") || !strings.Contains(string(raw), "18.00") {
		t.Fatalf("zatca = %+v %q", e, raw)
	}
}

func TestAccountingExport(t *testing.T) {
	g := setupGrowth(t)
	bid, sid, owner, _, cashier := g.indianShop("IN", "32ABCDE1234F1Z5")
	g.docs.set(testDoc(sid, "d1", "MAIN-1", "32AAACB1234C1Z2", time.Date(2026, 11, 30, 6, 0, 0, 0, time.UTC)))
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/accounting", map[string]any{"company": "Kochi Mart (2026-27)",
		"ledgers": map[string]string{"upi": "HDFC UPI", "tax:CGST": "Output CGST 9%"}}, nil)
	get := func(u user, path string) (int, string) {
		req, _ := http.NewRequest("GET", g.srv.URL+path, nil)
		req.Header.Set("X-Test-User", u.id+" "+u.email)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(b)
	}
	code, x := get(owner, "/businesses/"+bid+"/exports/tally.xml?from=2026-11-01&to=2026-11-30")
	if code != 200 || !strings.Contains(x, "<SVCURRENTCOMPANY>Kochi Mart (2026-27)</SVCURRENTCOMPANY>") ||
		!strings.Contains(x, "<LEDGERNAME>HDFC UPI</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-118.00</AMOUNT>") ||
		!strings.Contains(x, "<LEDGERNAME>Output CGST 9%</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>9.00</AMOUNT>") {
		t.Fatalf("%d %s", code, x)
	}
	code, c := get(owner, "/businesses/"+bid+"/exports/journal.csv?from=2026-11-01&to=2026-11-30")
	if code != 200 || !strings.Contains(c, "2026-11-30,Sales,MAIN-1,Hotel Blue,Sales,,100.00,") {
		t.Fatalf("%d %s", code, c)
	}
	if code, _ := get(cashier, "/businesses/"+bid+"/exports/tally.xml"); code != 403 {
		t.Fatalf("cashier exports: %d", code)
	}
}

func TestPayments(t *testing.T) {
	g := setupGrowth(t)
	ctx := context.Background()
	bid, sid, owner, _, cashier := g.indianShop("IN", "")
	base := "/stores/" + sid + "/payments"
	var er errResp
	if got := g.do(cashier, "POST", base, map[string]any{"method": "upi", "amount": 11850}, &er); got != 422 || er.Field != "upiVpa" {
		t.Fatalf("no VPA: %d %+v", got, er)
	}
	g.must(200, owner, "PUT", "/businesses/"+bid+"/settings/payments", map[string]any{"upiVpa": "kochimart@okaxis", "terminal": "sandbox", "terminalId": "T1"}, nil)
	var p struct {
		ID, Status, Link, Method string
	}
	g.must(201, cashier, "POST", base, map[string]any{"method": "upi", "amount": 11850, "refModule": "retail", "refNo": "MAIN-3"}, &p)
	if p.Status != "pending" || !strings.HasPrefix(p.Link, "upi://pay?pa=kochimart%40okaxis&pn=Kochi%20Mart&am=118.50&cu=INR&tn=Bill%20MAIN-3&tr=") {
		t.Fatalf("upi = %+v", p)
	}
	use := func(id, method string, amount int64, by string) error {
		return g.tx(func(tx pgx.Tx) error { return g.biz.UsePaymentIntent(ctx, tx, sid, id, method, amount, by) })
	}
	var conflict *apperr.Conflict
	if err := use(p.ID, "upi", 11850, "retail:s1"); !errorsAs(err, &conflict) {
		t.Fatalf("used before paid: %v", err)
	}
	g.must(200, cashier, "POST", base+"/"+p.ID+"/confirm", nil, &p)
	if p.Status != "succeeded" {
		t.Fatalf("confirmed = %+v", p)
	}
	if err := use(p.ID, "upi", 100, "retail:s1"); !isInvalidField(err, "intentId") {
		t.Fatalf("wrong amount: %v", err)
	}
	if err := use(p.ID, "upi", 11850, "retail:s1"); err != nil {
		t.Fatal(err)
	}
	if err := use(p.ID, "upi", 11850, "retail:s1"); err != nil {
		t.Fatalf("idempotent use: %v", err)
	}
	if err := use(p.ID, "upi", 11850, "retail:s2"); !errorsAs(err, &conflict) {
		t.Fatalf("used twice: %v", err)
	}
	// Card on the sandbox terminal: approved on the first poll; .13 is declined.
	g.must(201, cashier, "POST", base, map[string]any{"method": "card", "amount": 5000}, &p)
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "succeeded" {
		t.Fatalf("card = %+v", p)
	}
	if got := g.do(cashier, "POST", base+"/"+p.ID+"/confirm", nil, nil); got != 422 {
		t.Fatalf("confirming a card payment by hand: %d", got)
	}
	g.must(201, cashier, "POST", base, map[string]any{"method": "card", "amount": 5013}, &p)
	g.must(200, cashier, "GET", base+"/"+p.ID, nil, &p)
	if p.Status != "failed" {
		t.Fatalf("declined = %+v", p)
	}
	g.must(201, cashier, "POST", base, map[string]any{"method": "card", "amount": 5042}, &p)
	g.must(200, cashier, "POST", base+"/"+p.ID+"/cancel", nil, &p)
	if p.Status != "cancelled" {
		t.Fatalf("cancelled = %+v", p)
	}
	var audit []struct{ Action string }
	g.must(200, owner, "GET", "/businesses/"+bid+"/audit?action=payment.", nil, &audit)
	if len(audit) != 1 {
		t.Fatalf("audit = %+v", audit)
	}
}

func errorsAs[T error](err error, target *T) bool { return errors.As(err, target) }

func isInvalidField(err error, field string) bool {
	var inv *apperr.Invalid
	return errors.As(err, &inv) && inv.Field == field
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }
