// Package restaurant is the module for restaurants ("hotels" in South Asian usage): a business-wide menu with
// recipes (bill of materials), ingredient stock per outlet, tables, orders from every channel (dine-in, takeaway,
// delivery and Swiggy/Zomato through package online), kitchen order tickets (KOT) and a kitchen display, bills and
// payments, and the daily report.
//
// Stock is recipe-driven: sending a KOT deducts what its dishes' recipes use, and a dish whose ingredients have run
// out is unavailable at the till and sold out on every online channel.
//
// Routes: /businesses/:bid/restaurant/{categories,items,ingredients} and
// /stores/:sid/restaurant/{menu,tables,floor,orders,kots,stock,reports,online…}.
// Tables: restaurant_* (migrations/). Permissions: restaurant.fga. Roles: waiter, kitchen, biller.
// Limit: restaurant.menu_items (active dishes; Free: 100).
package restaurant

import (
	"context"
	"embed"
	"io/fs"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/modules/restaurant/online"
	"github.com/muhsinmoosa/pos/api/internal/plans"
)

//go:embed migrations/*.sql
var migrations embed.FS

//go:embed restaurant.fga
var fga string

const ID = "restaurant"

// LimitMenuItems is the plan limit on active dishes across the business.
const LimitMenuItems = "restaurant.menu_items"

// OpenFGA relations (restaurant.fga).
const (
	CanManageMenu            authz.Relation = "can_manage_menu" // business
	CanTakeOrders            authz.Relation = "can_take_orders"
	CanSettle                authz.Relation = "can_settle"
	CanCook                  authz.Relation = "can_cook"
	CanVoid                  authz.Relation = "can_void"
	CanRunOutlet             authz.Relation = "can_run_outlet"
	CanViewRestaurantReports authz.Relation = "can_view_restaurant_reports"
)

var Info = module.Info{
	ID:          ID,
	Name:        "Restaurant",
	Description: "Restaurants and hotels: menu and recipes, tables, KOT and kitchen display, bills, ingredient stock, Swiggy and Zomato orders",
	Roles: []module.Role{
		{ID: "waiter", Name: "Waiter", Description: "Takes orders at tables and sends them to the kitchen"},
		{ID: "kitchen", Name: "Kitchen", Description: "Sees kitchen tickets and marks them preparing and ready"},
		{ID: "biller", Name: "Billing", Description: "Takes orders, prints bills and takes payments"},
	},
	Limits: []module.Limit{
		{Key: LimitMenuItems, Name: "Active menu items", Max: map[plans.ID]*int{plans.Free: plans.Ptr(100)}},
	},
}

// Options configure online ordering (Swiggy, Zomato… through a provider). Nil = off.
type Options struct {
	Online *online.Options
}

type Module struct {
	opts   Options
	svc    *Service
	online *online.Service
}

func Definition(opts Options) *Module { return &Module{opts: opts} }

func (m *Module) Wire(pool *pgxpool.Pool, biz *business.Service) {
	m.svc = &Service{pool: pool, biz: biz, now: time.Now}
	if m.opts.Online != nil {
		m.online = online.NewService(pool, biz, m.svc, *m.opts.Online)
		m.svc.online = m.online
	}
}

// Online is the online ordering service, nil when off (tests drive its worker directly).
func (m *Module) Online() *online.Service { return m.online }

func (m *Module) Info() module.Info { return Info }

func (m *Module) Migrations() fs.FS {
	sub, _ := fs.Sub(migrations, "migrations")
	return sub
}

func (m *Module) FGA() string { return fga }

func (m *Module) Routes(r module.Routes) {
	(&handlers{svc: m.svc}).register(r)
	if m.online != nil {
		online.NewHandlers(m.online).Register(r)
	}
}

// PublicRoutes: QR table ordering and provider webhooks (each authenticated by the secret token in its URL).
func (m *Module) PublicRoutes(r module.PublicRoutes) {
	(&handlers{svc: m.svc}).registerPublic(r.Group)
	if m.online != nil {
		online.NewHandlers(m.online).RegisterPublic(r.Group)
	}
}

// Run starts background work (the online channels worker).
func (m *Module) Run(ctx context.Context) {
	if m.online != nil {
		online.NewWorker(m.online).Run(ctx)
	}
}

func (m *Module) Usage(ctx context.Context, q module.Querier, businessID string) (map[string]int, error) {
	var n int
	err := q.QueryRow(ctx, `SELECT count(*) FROM restaurant_items WHERE business_id = $1 AND active`, businessID).Scan(&n)
	return map[string]int{LimitMenuItems: n}, err
}

type Service struct {
	pool   *pgxpool.Pool
	biz    *business.Service
	online *online.Service // nil when online ordering is off
	now    func() time.Time
}

// today is the outlet's current day as [from, to) instants in its time zone, and the date.
func (s *Service) day(ctx context.Context, storeID, date string) (time.Time, time.Time, string, error) {
	var tzName string
	if err := s.pool.QueryRow(ctx, `SELECT timezone FROM stores WHERE id = $1`, storeID).Scan(&tzName); err != nil {
		return time.Time{}, time.Time{}, "", err
	}
	tz, err := time.LoadLocation(tzName)
	if err != nil {
		tz = time.UTC
	}
	var from time.Time
	if date == "" {
		n := s.now().In(tz)
		from = time.Date(n.Year(), n.Month(), n.Day(), 0, 0, 0, 0, tz)
	} else if from, err = time.ParseInLocation("2006-01-02", date, tz); err != nil {
		return time.Time{}, time.Time{}, "", apperr.Invalidf("date", "YYYY-MM-DD")
	}
	return from, from.AddDate(0, 0, 1), from.Format("2006-01-02"), nil
}
