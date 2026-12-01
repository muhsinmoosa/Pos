// Package module is the plug-in system. The core (sign-in, businesses, locations, staff, plans, permissions) knows
// nothing about any industry. Everything a kind of business needs, a supermarket's till or a restaurant's kitchen,
// is a Module, and a business turns on the modules it uses.
//
// A module brings, all optional:
//   - Migrations: its own goose migrations with their own version table, run after the core's. Its tables are
//     prefixed with its ID (restaurant_orders…) and may reference core tables (businesses, stores, users) only.
//   - FGA: an OpenFGA module file (`module <id>` + `extend type business|store`) adding its roles and permissions.
//   - Roles: store roles people can be given (cashier, receptionist…), each an OpenFGA relation on store.
//   - Limits: per-plan maximums ("restaurant.menu_items": 100 on Free), checked with business.Service.CheckLimit.
//   - Routes: mounted under /businesses/:bid/<id>/… and /stores/:sid/<id>/…, reachable only when the business has
//     the module turned on (otherwise 404).
//
// To add a module: implement Module in internal/modules/<id>, add it to modules.All(), done. See docs/modules.md.
package module

import (
	"context"
	"io/fs"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/plans"
)

// Querier is a pool or a transaction.
type Querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Role is a store role a module adds. Its ID is also the OpenFGA relation on `store` (defined in the module's FGA).
type Role struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	// Elevated roles can only be given by business owners/admins (can_manage_store); others also by store managers.
	Elevated bool `json:"elevated"`
}

// Limit is a per-plan maximum. Key is "<module>.<what>", e.g. "restaurant.menu_items". A plan missing from Max, or mapped to
// nil, is unlimited.
type Limit struct {
	Key  string            `json:"key"`
	Name string            `json:"name"`
	Max  map[plans.ID]*int `json:"-"`
}

// Info describes a module to the apps (GET /public/modules).
type Info struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Description string  `json:"description"`
	Roles       []Role  `json:"roles"`
	Limits      []Limit `json:"limits"`
}

// Routes are the router groups a module registers into. Inside Business, c.Param("bid") is the business; inside
// Store, c.Param("sid") is the store. Callers are signed in and the module is on for that business; each handler
// still checks the caller's permission (OpenFGA).
type Routes struct {
	Business gin.IRoutes // /businesses/:bid/<id>
	Store    gin.IRoutes // /stores/:sid/<id>
}

// PublicRoutes is the group a module's sign-in-free routes go in: /public/<id>. Each route authenticates its caller
// itself (e.g. a webhook's secret token).
type PublicRoutes struct {
	Group gin.IRoutes
}

// PublicRouter is optional: modules with webhooks or other public routes implement it.
type PublicRouter interface {
	PublicRoutes(r PublicRoutes)
}

// Runner is optional: modules with background work (queues, sync) implement it. Run blocks until ctx ends.
type Runner interface {
	Run(ctx context.Context)
}

type Module interface {
	Info() Info
	// Migrations returns a directory of goose *.sql files, or nil.
	Migrations() fs.FS
	// FGA returns the module's OpenFGA module file, or "".
	FGA() string
	// Routes registers the module's endpoints.
	Routes(r Routes)
	// Usage counts what the module's limits measure, for one business (keys as in Info().Limits).
	Usage(ctx context.Context, q Querier, businessID string) (map[string]int, error)
}
