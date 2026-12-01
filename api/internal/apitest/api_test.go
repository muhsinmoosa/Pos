// Package apitest drives the whole API over HTTP against a real Postgres (TEST_POSTGRES_URL) with the in-memory
// authorizer standing in for OpenFGA and a header standing in for Hydra/Kratos.
package apitest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/httpapi"
	"github.com/muhsinmoosa/pos/api/internal/modules"
	"github.com/muhsinmoosa/pos/api/internal/modules/restaurant"
	"github.com/muhsinmoosa/pos/api/internal/modules/restaurant/online"
	"github.com/muhsinmoosa/pos/api/internal/testdb"
	"github.com/muhsinmoosa/pos/api/internal/users"
)

// headerAuth: "X-Test-User: <uuid> <email>".
type headerAuth struct{}

func (headerAuth) Authenticate(r *http.Request) (auth.User, error) {
	id, email, ok := strings.Cut(r.Header.Get("X-Test-User"), " ")
	if !ok {
		return auth.User{}, errors.New("no user")
	}
	return auth.User{ID: id, Email: email, Name: strings.Split(email, "@")[0], EmailVerified: !strings.HasPrefix(email, "unverified")}, nil
}

type env struct {
	t    *testing.T
	srv  *httptest.Server
	mods []modules.Wirable
}

type user struct {
	id, email string
}

func newUser(name string) user { return user{id: uuid.NewString(), email: name + "@example.com"} }

func setup(t *testing.T) *env {
	gin.SetMode(gin.TestMode)
	gin.DefaultWriter = io.Discard // no request log lines in test output
	mods := modules.Available(testSettings)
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
	outbox := authz.NewOutbox(pool, mem)
	biz := business.NewService(pool, mem, outbox, reg)
	modules.Wire(mods, pool, biz)
	r := httpapi.NewRouter(httpapi.Deps{
		Auth:        headerAuth{},
		Users:       users.NewStore(pool),
		Authz:       mem,
		AdminEmails: []string{"op@example.com"},
		Features:    []httpapi.Feature{business.NewHandlers(biz, mem)},
		Modules:     reg,
		Pool:        pool,
	})
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	return &env{t: t, srv: srv, mods: mods}
}

// do sends a request and decodes the JSON answer into out (if not nil). Returns the status.
func (e *env) do(u user, method, path string, body any, out any) int {
	e.t.Helper()
	var rd *bytes.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rd = bytes.NewReader(raw)
	} else {
		rd = bytes.NewReader(nil)
	}
	req, _ := http.NewRequestWithContext(context.Background(), method, e.srv.URL+path, rd)
	req.Header.Set("Content-Type", "application/json")
	if u.id != "" {
		req.Header.Set("X-Test-User", u.id+" "+u.email)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	if out != nil {
		_ = json.NewDecoder(res.Body).Decode(out)
	}
	return res.StatusCode
}

// must fails the test unless the status is want.
func (e *env) must(want int, u user, method, path string, body any, out any) {
	e.t.Helper()
	var raw json.RawMessage
	got := e.do(u, method, path, body, &raw)
	if got != want {
		e.t.Fatalf("%s %s: status %d, want %d: %s", method, path, got, want, raw)
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			e.t.Fatal(err)
		}
	}
}

type bizResp struct {
	ID      string          `json:"id"`
	Plan    string          `json:"plan"`
	Modules []string        `json:"modules"`
	Usage   map[string]int  `json:"usage"`
	Limits  map[string]*int `json:"limits"`
}

type storeResp struct {
	ID   string `json:"id"`
	Code string `json:"code"`
	Role string `json:"role"`
}

type errResp struct {
	Error string `json:"error"`
	Limit string `json:"limit"`
	Max   int    `json:"max"`
	Field string `json:"field"`
}

// newBusiness signs up an owner with a business and its first store.
func (e *env) newBusiness(owner user, includeTax bool) (string, string) {
	var b bizResp
	e.must(201, owner, "POST", "/businesses", map[string]any{"name": "Fresh Mart", "storeName": "Main", "timezone": "Asia/Kolkata",
		"pricesIncludeTax": includeTax}, &b)
	var stores []storeResp
	e.must(200, owner, "GET", "/businesses/"+b.ID+"/stores", nil, &stores)
	if len(stores) != 1 || stores[0].Code != "MAIN" || stores[0].Role != "owner" {
		e.t.Fatalf("stores = %+v", stores)
	}
	return b.ID, stores[0].ID
}

type productResp struct {
	ID     string `json:"id"`
	Active bool   `json:"active"`
}

func (e *env) product(owner user, bid string, body map[string]any) productResp {
	e.t.Helper()
	var p productResp
	e.must(201, owner, "POST", "/businesses/"+bid+"/retail/products", body, &p)
	return p
}

func TestUnauthenticated(t *testing.T) {
	e := setup(t)
	if got := e.do(user{}, "GET", "/me", nil, nil); got != 401 {
		t.Fatalf("status %d", got)
	}
	var plans []struct {
		ID     string
		Limits map[string]*int
	}
	e.must(200, user{}, "GET", "/public/plans", nil, &plans)
	if len(plans) != 2 || *plans[0].Limits["retail.active_products"] != 100 || *plans[0].Limits["stores"] != 1 ||
		plans[1].Limits["stores"] != nil || plans[1].Limits["retail.active_products"] != nil {
		t.Fatalf("plans = %+v", plans)
	}
	var mods []struct {
		ID    string
		Roles []struct{ ID string }
	}
	e.must(200, user{}, "GET", "/public/modules", nil, &mods)
	if len(mods) < 2 || mods[0].ID != "core" || mods[0].Roles[0].ID != "manager" {
		t.Fatalf("modules = %+v", mods)
	}
}

func TestFreePlanLimitsAndUpgrade(t *testing.T) {
	e := setup(t)
	owner, op := newUser("owner"), newUser("op")
	bid, _ := e.newBusiness(owner, true)

	// Free: one store.
	var er errResp
	if got := e.do(owner, "POST", "/businesses/"+bid+"/stores", map[string]any{"name": "North", "code": "N1"}, &er); got != 402 ||
		er.Error != "plan_limit" || er.Limit != "stores" || er.Max != 1 {
		t.Fatalf("second store: %d %+v", got, er)
	}

	// Free: 100 active products at a time.
	for i := range 100 {
		e.product(owner, bid, map[string]any{"name": fmt.Sprintf("Item %03d", i), "price": 1000, "barcode": fmt.Sprintf("890%010d", i)})
	}
	if got := e.do(owner, "POST", "/businesses/"+bid+"/retail/products", map[string]any{"name": "One too many", "price": 10}, &er); got != 402 ||
		er.Limit != "retail.active_products" || er.Max != 100 {
		t.Fatalf("101st active product: %d %+v", got, er)
	}
	inactive := e.product(owner, bid, map[string]any{"name": "Seasonal", "price": 500, "active": false})
	if inactive.Active {
		t.Fatal("should be inactive")
	}
	activate := map[string]any{"name": "Seasonal", "price": 500, "active": true}
	if got := e.do(owner, "PUT", "/businesses/"+bid+"/retail/products/"+inactive.ID, activate, &er); got != 402 {
		t.Fatalf("activate over limit: %d", got)
	}
	// Archive one, then the seasonal product fits.
	var page struct {
		Items []productResp
		Total int
	}
	e.must(200, owner, "GET", "/businesses/"+bid+"/retail/products?active=true&limit=1", nil, &page)
	if page.Total != 100 {
		t.Fatalf("active total = %d", page.Total)
	}
	e.must(204, owner, "DELETE", "/businesses/"+bid+"/retail/products/"+page.Items[0].ID, nil, nil)
	e.must(200, owner, "PUT", "/businesses/"+bid+"/retail/products/"+inactive.ID, activate, nil)

	var b bizResp
	e.must(200, owner, "GET", "/businesses/"+bid, nil, &b)
	if b.Usage["retail.active_products"] != 100 || b.Usage["stores"] != 1 || b.Plan != "free" || len(b.Modules) != 1 ||
		*b.Limits["retail.active_products"] != 100 {
		t.Fatalf("business = %+v", b)
	}

	// Only platform admins change plans; the owner can't upgrade themself here.
	if got := e.do(owner, "PUT", "/platform/businesses/"+bid+"/plan", map[string]any{"plan": "pro"}, nil); got != 403 {
		t.Fatalf("owner set plan: %d", got)
	}
	e.must(200, op, "PUT", "/platform/businesses/"+bid+"/plan", map[string]any{"plan": "pro"}, &b)
	if b.Plan != "pro" {
		t.Fatalf("plan = %s", b.Plan)
	}
	e.product(owner, bid, map[string]any{"name": "Now allowed", "price": 10})
	e.must(201, owner, "POST", "/businesses/"+bid+"/stores", map[string]any{"name": "North", "code": "N1", "timezone": "Asia/Kolkata"}, nil)

	// Duplicate barcode.
	if got := e.do(owner, "POST", "/businesses/"+bid+"/retail/products", map[string]any{"name": "Dup", "price": 1, "barcode": "8900000000001"}, &er); got != 409 ||
		er.Field != "barcode" {
		t.Fatalf("duplicate barcode: %d %+v", got, er)
	}
}

type saleResp struct {
	ID        string `json:"id"`
	Number    int64  `json:"number"`
	ReceiptNo string `json:"receiptNo"`
	Status    string `json:"status"`
	Lines     []struct {
		ID        string  `json:"id"`
		Quantity  float64 `json:"quantity"`
		UnitPrice int64   `json:"unitPrice"`
		Tax       int64   `json:"tax"`
		Total     int64   `json:"total"`
	} `json:"lines"`
	Subtotal, Discount, Tax, Total, Paid, Change, Refunded int64
}

func TestSaleRefundAndReport(t *testing.T) {
	e := setup(t)
	owner, cashier, stranger := newUser("owner"), newUser("cashier"), newUser("stranger")
	bid, sid := e.newBusiness(owner, true)
	rice := e.product(owner, bid, map[string]any{"name": "Basmati rice", "unit": "kg", "price": 12000, "taxRateBps": 500, "barcode": "8901"})
	soap := e.product(owner, bid, map[string]any{"name": "Soap", "price": 4500, "taxRateBps": 1800, "barcode": "8902"})
	e.must(200, owner, "POST", "/stores/"+sid+"/retail/inventory/adjustments", map[string]any{"productId": rice.ID, "change": 50, "reason": "receive"}, nil)
	e.must(200, owner, "PUT", "/stores/"+sid+"/retail/inventory/"+soap.ID, map[string]any{"priceOverride": 4000, "reorderLevel": 5}, nil)

	// The cashier must have signed in once before being added.
	e.must(200, cashier, "GET", "/me", nil, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)

	var catalogPage struct {
		Items []struct {
			ID         string  `json:"id"`
			StorePrice int64   `json:"storePrice"`
			Stock      float64 `json:"stock"`
		}
		Total int
	}
	e.must(200, cashier, "GET", "/stores/"+sid+"/retail/catalog?barcode=8902", nil, &catalogPage)
	if catalogPage.Total != 1 || catalogPage.Items[0].StorePrice != 4000 {
		t.Fatalf("catalog = %+v", catalogPage)
	}

	saleID := uuid.NewString()
	sale := map[string]any{
		"id": saleID,
		"lines": []map[string]any{
			{"productId": rice.ID, "quantity": 1.5},                 // 180.00, 5% incl → tax 8.57
			{"productId": soap.ID, "quantity": 2, "discount": 1000}, // 80.00 − 10.00 = 70.00, 18% incl → tax 10.68
		},
		"payments": []map[string]any{{"method": "upi", "amount": 10000}, {"method": "cash", "amount": 20000}},
	}
	var s saleResp
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", sale, &s)
	if s.Subtotal != 26000 || s.Discount != 1000 || s.Total != 25000 || s.Tax != 857+1068 || s.Change != 5000 || s.ReceiptNo != "MAIN-000001" {
		t.Fatalf("sale = %+v", s)
	}
	// Resent from an offline queue: same sale, 200.
	var again saleResp
	e.must(200, cashier, "POST", "/stores/"+sid+"/retail/sales", sale, &again)
	if again.Number != s.Number {
		t.Fatal("resend made a new sale")
	}
	// Paying less than the total is refused.
	short := map[string]any{"id": uuid.NewString(), "lines": []map[string]any{{"productId": soap.ID, "quantity": 1}},
		"payments": []map[string]any{{"method": "card", "amount": 3999}}}
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales", short, nil); got != 422 {
		t.Fatalf("short payment: %d", got)
	}
	// Card can't be overpaid.
	short["payments"] = []map[string]any{{"method": "card", "amount": 5000}}
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales", short, nil); got != 422 {
		t.Fatalf("card overpay: %d", got)
	}

	var inv struct {
		Items []struct {
			Product  struct{ ID string }
			Quantity float64
		}
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/inventory?q=rice", nil, &inv)
	if inv.Items[0].Quantity != 48.5 {
		t.Fatalf("rice stock = %v", inv.Items[0].Quantity)
	}

	// Cashiers can't refund, view inventory or manage the catalog; strangers can't see the store.
	refund := map[string]any{"id": uuid.NewString(), "method": "cash", "lines": []map[string]any{{"lineId": s.Lines[1].ID, "quantity": 1}}}
	for _, c := range []struct {
		u      user
		method string
		path   string
		body   any
		want   int
	}{
		{cashier, "POST", "/stores/" + sid + "/retail/sales/" + saleID + "/refunds", refund, 403},
		{cashier, "GET", "/stores/" + sid + "/retail/inventory", nil, 403},
		{cashier, "POST", "/businesses/" + bid + "/retail/products", map[string]any{"name": "x", "price": 1}, 403},
		{cashier, "GET", "/stores/" + sid + "/retail/reports/daily", nil, 403},
		{stranger, "GET", "/stores/" + sid + "/retail/sales/" + saleID, nil, 404},
		{stranger, "GET", "/businesses/" + bid, nil, 404},
		{stranger, "POST", "/stores/" + sid + "/retail/sales", sale, 404},
	} {
		if got := e.do(c.u, c.method, c.path, c.body, nil); got != c.want {
			t.Errorf("%s %s %s: %d, want %d", c.u.email, c.method, c.path, got, c.want)
		}
	}
	var cashierSale saleResp
	e.must(200, cashier, "GET", "/stores/"+sid+"/retail/sales/"+saleID, nil, &cashierSale)

	// Refund the two soaps one at a time: the shares add up to the line total exactly.
	var r1, r2 struct{ Amount, Tax int64 }
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/sales/"+saleID+"/refunds", refund, &r1)
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/sales/"+saleID+"/refunds", refund, &r1) // resend: same refund
	refund2 := map[string]any{"id": uuid.NewString(), "method": "cash", "lines": []map[string]any{{"lineId": s.Lines[1].ID, "quantity": 1}}}
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/sales/"+saleID+"/refunds", refund2, &r2)
	if r1.Amount+r2.Amount != 7000 || r1.Tax+r2.Tax != 1068 {
		t.Fatalf("refunds %+v %+v", r1, r2)
	}
	refund2["id"] = uuid.NewString()
	if got := e.do(owner, "POST", "/stores/"+sid+"/retail/sales/"+saleID+"/refunds", refund2, nil); got != 422 {
		t.Fatalf("over-refund: %d", got)
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/sales/"+saleID, nil, &s)
	if s.Status != "partially_refunded" || s.Refunded != 7000 {
		t.Fatalf("after refunds: %s %d", s.Status, s.Refunded)
	}

	var rep struct {
		SalesCount int
		ItemsSold  float64
		Total      int64
		Refunds    int64
		Net        int64
		ByMethod   map[string]int64
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/reports/daily", nil, &rep)
	if rep.SalesCount != 1 || rep.ItemsSold != 3.5 || rep.Total != 25000 || rep.Refunds != 7000 || rep.Net != 18000 ||
		rep.ByMethod["upi"] != 10000 || rep.ByMethod["cash"] != 20000-5000-7000 {
		t.Fatalf("report = %+v", rep)
	}

	var list struct {
		Items []saleResp
		Total int
	}
	e.must(200, cashier, "GET", "/stores/"+sid+"/retail/sales?q=main-000001", nil, &list)
	if list.Total != 1 || len(list.Items[0].Lines) != 2 {
		t.Fatalf("list = %+v", list)
	}
}

func TestTaxExclusivePrices(t *testing.T) {
	e := setup(t)
	owner := newUser("owner")
	_, sid := e.newBusiness(owner, false)
	var bs []bizResp
	var me struct{ Businesses []bizResp }
	e.must(200, owner, "GET", "/me", nil, &me)
	bs = me.Businesses
	p := e.product(owner, bs[0].ID, map[string]any{"name": "Notebook", "price": 9999, "taxRateBps": 1200})
	var s saleResp
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/sales", map[string]any{"id": uuid.NewString(),
		"lines":    []map[string]any{{"productId": p.ID, "quantity": 3}},
		"payments": []map[string]any{{"method": "card", "amount": 33597}}}, &s)
	// 299.97 + 12% = 35.9964 → 36.00 tax, 335.97 total
	if s.Tax != 3600 || s.Total != 33597 {
		t.Fatalf("sale = %+v", s)
	}
}

func TestStaffRoles(t *testing.T) {
	e := setup(t)
	owner, admin, manager, cashier, op := newUser("owner"), newUser("admin"), newUser("manager"), newUser("cashier"), newUser("op")
	bid, sid := e.newBusiness(owner, true)
	for _, u := range []user{admin, manager, cashier} {
		e.must(200, u, "GET", "/me", nil, nil)
	}
	if got := e.do(owner, "POST", "/businesses/"+bid+"/members", map[string]any{"email": "nobody@example.com", "role": "admin"}, nil); got != 422 {
		t.Fatalf("unknown email: %d", got)
	}
	// Someone who signed up with an address they haven't verified can't be found by it.
	squatter := user{id: uuid.NewString(), email: "unverified-" + admin.email}
	e.must(200, squatter, "GET", "/me", nil, nil)
	if got := e.do(owner, "POST", "/businesses/"+bid+"/members", map[string]any{"email": squatter.email, "role": "admin"}, nil); got != 422 {
		t.Fatalf("unverified email: %d", got)
	}
	e.must(201, owner, "POST", "/businesses/"+bid+"/members", map[string]any{"email": admin.email, "role": "admin"}, nil)
	// A business admin adds a manager; the manager adds a cashier but not another manager.
	e.must(201, admin, "POST", "/stores/"+sid+"/members", map[string]any{"email": manager.email, "role": "manager"}, nil)
	e.must(201, manager, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	if got := e.do(manager, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "manager"}, nil); got != 403 {
		t.Fatalf("manager promoting: %d", got)
	}
	// Admins run the business but can't change billing; nobody removes the owner.
	if got := e.do(admin, "DELETE", "/businesses/"+bid+"/members/"+owner.id, nil, nil); got != 404 {
		t.Fatalf("remove owner: %d", got)
	}
	var me struct {
		Stores     []storeResp
		Businesses []struct {
			ID   string
			Role string
		}
		IsPlatformAdmin bool
	}
	e.must(200, cashier, "GET", "/me", nil, &me)
	if len(me.Stores) != 1 || me.Stores[0].Role != "cashier" || len(me.Businesses) != 1 || me.Businesses[0].Role != "" || me.IsPlatformAdmin {
		t.Fatalf("cashier me = %+v", me)
	}
	e.must(200, op, "GET", "/me", nil, &me)
	if !me.IsPlatformAdmin {
		t.Fatal("op should be a platform admin")
	}
	// Removing the cashier takes their access away at once.
	e.must(204, manager, "DELETE", "/stores/"+sid+"/members/"+cashier.id, nil, nil)
	if got := e.do(cashier, "GET", "/stores/"+sid+"/retail/catalog", nil, nil); got != 404 {
		t.Fatalf("removed cashier: %d", got)
	}
}

func TestSalesDateFilterUsesStoreTimezone(t *testing.T) {
	e := setup(t)
	owner := newUser("owner")
	bid, sid := e.newBusiness(owner, true) // Asia/Kolkata, UTC+5:30
	p := e.product(owner, bid, map[string]any{"name": "Milk", "price": 3000})
	// 20:00 UTC two days ago is 01:30 the next day in Kolkata.
	d := time.Now().UTC().AddDate(0, 0, -2)
	at := time.Date(d.Year(), d.Month(), d.Day(), 20, 0, 0, 0, time.UTC)
	utcDay, kolkataDay := at.Format("2006-01-02"), at.AddDate(0, 0, 1).Format("2006-01-02")
	e.must(201, owner, "POST", "/stores/"+sid+"/retail/sales", map[string]any{"id": uuid.NewString(), "occurredAt": at.Format(time.RFC3339),
		"lines": []map[string]any{{"productId": p.ID, "quantity": 1}}, "payments": []map[string]any{{"method": "cash", "amount": 3000}}}, nil)
	var list struct{ Total int }
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/sales?from="+kolkataDay+"&to="+kolkataDay, nil, &list)
	if list.Total != 1 {
		t.Fatalf("%s (Kolkata) total = %d", kolkataDay, list.Total)
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/sales?from="+utcDay+"&to="+utcDay, nil, &list)
	if list.Total != 0 {
		t.Fatalf("%s (Kolkata) total = %d", utcDay, list.Total)
	}
}

// sandbox is the online ordering provider the tests use (it records what would have been sent).
var sandbox = &online.Sandbox{}

var testSettings = func() modules.Settings {
	sealer, _ := online.NewSealer("test-secret")
	return modules.Settings{Restaurant: restaurant.Options{Online: &online.Options{
		Providers: map[string]online.Provider{"sandbox": sandbox}, Sealer: sealer, PublicURL: "http://api.test"}}}
}()
