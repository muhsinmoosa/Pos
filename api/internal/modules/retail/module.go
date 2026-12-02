// Package retail is the module for supermarkets, hypermarkets, groceries and other shops: a business-wide catalog
// (variants, packs, scale labels, promotions, price lists), tills (sales that work offline, held bills, exchanges),
// stock per location (batches with expiry, counts, transfers), purchasing, refunds and reports. Sales and refunds
// count in the core reports as invoices and credit notes (module.Reporter).
//
// Routes: /businesses/:bid/retail/{categories,products,settings,promotions,price-lists,customers} and
// /stores/:sid/retail/{catalog,scan,inventory,batches,counts,transfers,sales,exchanges,held-bills,purchase-orders,
// grns,purchase-returns,reorder,reports}.
// Tables: retail_* (migrations/). Permissions: retail.fga. Role: cashier. Limit: retail.active_products.
package retail

import (
	"context"
	"embed"
	"io/fs"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/catalog"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/inventory"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/purchasing"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/sales"
	"github.com/muhsinmoosa/pos/api/internal/plans"
)

//go:embed migrations/*.sql
var migrations embed.FS

//go:embed retail.fga
var fga string

const ID = "retail"

// Info is what the module declares; it needs no database, so the registry can be built before connecting.
var Info = module.Info{
	ID:          ID,
	Name:        "Retail",
	Description: "Supermarkets, groceries and shops: catalog with variants and packs, barcode and scale-label tills that work offline, promotions, stock with batches, purchasing, refunds and exchanges, reports",
	Roles: []module.Role{
		{ID: "cashier", Name: "Cashier", Description: "Sells at the till and looks up sales"},
	},
	Limits: []module.Limit{
		{Key: catalog.LimitActiveProducts, Name: "Active products", Max: map[plans.ID]*int{plans.Free: plans.Ptr(100)}},
	},
}

type Module struct {
	catalog   *catalog.Handlers
	inventory *inventory.Handlers
	sales     *sales.Handlers
	salesSvc  *sales.Service
	purchase  *purchasing.Handlers
}

// Definition is the module without services, for building the registry and the OpenFGA model.
func Definition() *Module { return &Module{} }

// Wire gives the module its services once the database and the core are up.
func (m *Module) Wire(pool *pgxpool.Pool, biz *business.Service) {
	m.catalog = catalog.NewHandlers(catalog.NewService(pool, biz))
	m.inventory = inventory.NewHandlers(inventory.NewService(pool, biz))
	m.salesSvc = sales.NewService(pool, biz)
	m.sales = sales.NewHandlers(m.salesSvc)
	m.purchase = purchasing.NewHandlers(purchasing.NewService(pool, biz))
}

func (m *Module) Info() module.Info { return Info }

func (m *Module) Migrations() fs.FS {
	sub, _ := fs.Sub(migrations, "migrations")
	return sub
}

func (m *Module) FGA() string { return fga }

func (m *Module) Routes(r module.Routes) {
	m.catalog.RegisterBusiness(r.Business)
	m.catalog.RegisterStore(r.Store)
	m.inventory.RegisterStore(r.Store)
	m.sales.RegisterStore(r.Store)
	m.purchase.RegisterStore(r.Store)
}

// Document finds one sale or refund (module.DocumentFinder), for e-invoices.
func (m *Module) Document(ctx context.Context, _ module.Querier, businessID, id string) (module.Document, error) {
	return m.salesSvc.Document(ctx, businessID, id)
}

// Documents lists the module's sales and refunds for the core reports (module.Reporter).
func (m *Module) Documents(ctx context.Context, _ module.Querier, f module.ReportFilter) ([]module.Document, error) {
	return m.salesSvc.Documents(ctx, f)
}

func (m *Module) Usage(ctx context.Context, q module.Querier, businessID string) (map[string]int, error) {
	var n int
	err := q.QueryRow(ctx, `SELECT count(*) FROM retail_products WHERE business_id = $1 AND active`, businessID).Scan(&n)
	return map[string]int{catalog.LimitActiveProducts: n}, err
}
