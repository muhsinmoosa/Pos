package module

import (
	"context"
	"fmt"
	"maps"
	"regexp"
	"slices"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/plans"
)

var idRe = regexp.MustCompile(`^[a-z][a-z0-9]{1,19}$`)

// Path segments the core uses under /businesses/:bid and /stores/:sid; a module can't take them as its ID.
var reserved = []string{"core", "modules", "members", "stores", "plan", "public", "platform", "customers", "suppliers", "shifts",
	"pin", "audit", "reports", "settings", "vouchers", "messages", "einvoices", "exports", "payments"}

// CoreRoles are the store roles of the core: every business has them, whatever modules are on.
var CoreRoles = []Role{
	{ID: "manager", Name: "Manager", Description: "Runs this location: staff, stock, settings of the turned-on modules", Elevated: true},
}

// CoreLimits are the core's per-plan maximums.
var CoreLimits = []Limit{
	{Key: "stores", Name: "Locations", Max: map[plans.ID]*int{plans.Free: plans.Ptr(1)}},
}

// Registry holds the modules this API was built with.
type Registry struct {
	mods  []Module
	byID  map[string]Module
	roles map[string]string // role → module ID ("" = core)
}

// NewRegistry checks that IDs, roles and limit keys don't clash.
func NewRegistry(mods ...Module) (*Registry, error) {
	r := &Registry{byID: map[string]Module{}, roles: map[string]string{}}
	for _, role := range CoreRoles {
		r.roles[role.ID] = ""
	}
	limits := map[string]bool{}
	for _, l := range CoreLimits {
		limits[l.Key] = true
	}
	for _, m := range mods {
		info := m.Info()
		if !idRe.MatchString(info.ID) {
			return nil, fmt.Errorf("module id %q: lower-case letters and digits, 2–20", info.ID)
		}
		if slices.Contains(reserved, info.ID) {
			return nil, fmt.Errorf("module id %q is reserved", info.ID)
		}
		if _, dup := r.byID[info.ID]; dup {
			return nil, fmt.Errorf("module %q registered twice", info.ID)
		}
		for _, role := range info.Roles {
			if owner, dup := r.roles[role.ID]; dup {
				return nil, fmt.Errorf("module %q: role %q already belongs to %q", info.ID, role.ID, owner)
			}
			r.roles[role.ID] = info.ID
		}
		for _, l := range info.Limits {
			if limits[l.Key] || len(l.Key) <= len(info.ID) || l.Key[:len(info.ID)+1] != info.ID+"." {
				return nil, fmt.Errorf("module %q: limit key %q must be unique and start with %q", info.ID, l.Key, info.ID+".")
			}
			limits[l.Key] = true
		}
		r.byID[info.ID] = m
		r.mods = append(r.mods, m)
	}
	return r, nil
}

// MustRegistry is NewRegistry for wiring code where a clash is a programming error.
func MustRegistry(mods ...Module) *Registry {
	r, err := NewRegistry(mods...)
	if err != nil {
		panic(err)
	}
	return r
}

func (r *Registry) All() []Module { return r.mods }

func (r *Registry) Known(id string) bool { _, ok := r.byID[id]; return ok }

// Get returns a module by ID.
func (r *Registry) Get(id string) (Module, bool) { m, ok := r.byID[id]; return m, ok }

func (r *Registry) Infos() []Info {
	out := make([]Info, 0, len(r.mods))
	for _, m := range r.mods {
		info := m.Info()
		if info.Roles == nil {
			info.Roles = []Role{}
		}
		if info.Limits == nil {
			info.Limits = []Limit{}
		}
		out = append(out, info)
	}
	return out
}

// RoleModule says which module a store role belongs to ("" = core). ok is false for an unknown role.
func (r *Registry) RoleModule(role string) (module string, ok bool) {
	module, ok = r.roles[role]
	return module, ok
}

// Role returns a role's definition.
func (r *Registry) Role(id string) (Role, bool) {
	for _, role := range CoreRoles {
		if role.ID == id {
			return role, true
		}
	}
	if m, ok := r.byID[r.roles[id]]; ok {
		for _, role := range m.Info().Roles {
			if role.ID == id {
				return role, true
			}
		}
	}
	return Role{}, false
}

// Limit returns the maximum for key on a plan; nil = unlimited (also for unknown keys).
func (r *Registry) Limit(plan plans.ID, key string) *int {
	for _, l := range r.allLimits() {
		if l.Key == key {
			return l.Max[plan]
		}
	}
	return nil
}

func (r *Registry) allLimits() []Limit {
	out := slices.Clone(CoreLimits)
	for _, m := range r.mods {
		out = append(out, m.Info().Limits...)
	}
	return out
}

// PlanView is a plan as the apps see it: every limit key → max (null = unlimited).
type PlanView struct {
	ID     plans.ID        `json:"id"`
	Name   string          `json:"name"`
	Limits map[string]*int `json:"limits"`
}

func (r *Registry) Plan(id plans.ID) PlanView {
	p := plans.Get(string(id))
	v := PlanView{ID: p.ID, Name: p.Name, Limits: map[string]*int{}}
	for _, l := range r.allLimits() {
		v.Limits[l.Key] = l.Max[p.ID]
	}
	return v
}

func (r *Registry) Plans() []PlanView {
	var out []PlanView
	for _, p := range plans.All() {
		out = append(out, r.Plan(p.ID))
	}
	return out
}

// Usage counts every module's limited things for a business (only modules it has on). The core's "stores" is
// counted by the caller.
func (r *Registry) Usage(ctx context.Context, q Querier, businessID string, enabled []string) (map[string]int, error) {
	out := map[string]int{}
	for _, m := range r.mods {
		if !slices.Contains(enabled, m.Info().ID) {
			continue
		}
		u, err := m.Usage(ctx, q, businessID)
		if err != nil {
			return nil, fmt.Errorf("module %s usage: %w", m.Info().ID, err)
		}
		maps.Copy(out, u)
	}
	return out, nil
}

// Mount adds every module's routes under authed (a group that already authenticates). Each module's groups first
// check the module is on for the business of :bid or :sid, answering 404 otherwise.
func (r *Registry) Mount(authed gin.IRouter, pool *pgxpool.Pool) {
	for _, m := range r.mods {
		id := m.Info().ID
		m.Routes(Routes{
			Business: authed.Group("/businesses/:bid/"+id, gate(pool, id, `SELECT EXISTS (SELECT 1 FROM business_modules
				WHERE business_id = $1 AND module = $2)`, "bid")),
			Store: authed.Group("/stores/:sid/"+id, gate(pool, id, `SELECT EXISTS (SELECT 1 FROM stores s
				JOIN business_modules bm ON bm.business_id = s.business_id WHERE s.id = $1 AND bm.module = $2)`, "sid")),
		})
	}
}

// MountPublic adds the public routes of modules that have any, under /public/<id>.
func (r *Registry) MountPublic(root gin.IRouter) {
	for _, m := range r.mods {
		if p, ok := m.(PublicRouter); ok {
			p.PublicRoutes(PublicRoutes{Group: root.Group("/public/" + m.Info().ID)})
		}
	}
}

// Run starts every module's background work and returns at once; it stops when ctx ends.
func (r *Registry) Run(ctx context.Context) {
	for _, m := range r.mods {
		if run, ok := m.(Runner); ok {
			go run.Run(ctx)
		}
	}
}

func gate(pool *pgxpool.Pool, module, query, param string) gin.HandlerFunc {
	return func(c *gin.Context) {
		id := c.Param(param)
		if !apperr.IsUUID(id) {
			apperr.Write(c, apperr.ErrNotFound)
			return
		}
		var on bool
		if err := pool.QueryRow(c.Request.Context(), query, id, module).Scan(&on); err != nil {
			apperr.Write(c, err)
			return
		}
		if !on {
			apperr.Write(c, apperr.ErrNotFound)
			return
		}
		c.Next()
	}
}
