// Package modules lists the modules compiled into the API and wires them. Adding a module = adding it to Available.
package modules

import (
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/db"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/modules/restaurant"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail"
)

// Wirable is a module that gets its services once the database and the core are up.
type Wirable interface {
	module.Module
	Wire(pool *pgxpool.Pool, biz *business.Service)
}

// Settings are the modules' own settings (from config).
type Settings struct {
	Restaurant restaurant.Options
}

// Available returns every module this build includes (fresh instances).
func Available(s Settings) []Wirable {
	return []Wirable{retail.Definition(), restaurant.Definition(s.Restaurant)}
}

// Select keeps the modules named in ids (all of them when ids is empty), in Available's order.
func Select(ids []string, s Settings) ([]Wirable, error) {
	all := Available(s)
	if len(ids) == 0 {
		return all, nil
	}
	var out []Wirable
	for _, id := range ids {
		if !slices.ContainsFunc(all, func(m Wirable) bool { return m.Info().ID == id }) {
			return nil, fmt.Errorf("unknown module %q", id)
		}
	}
	for _, m := range all {
		if slices.Contains(ids, m.Info().ID) {
			out = append(out, m)
		}
	}
	return out, nil
}

// Registry builds the registry for these modules.
func Registry(mods []Wirable) (*module.Registry, error) {
	plain := make([]module.Module, len(mods))
	for i, m := range mods {
		plain[i] = m
	}
	return module.NewRegistry(plain...)
}

// Migrations lists the modules' migration sets for db.Open.
func Migrations(mods []Wirable) []db.Migrations {
	var out []db.Migrations
	for _, m := range mods {
		if dir := m.Migrations(); dir != nil {
			out = append(out, db.Migrations{Name: m.Info().ID, Dir: dir})
		}
	}
	return out
}

// Model builds the OpenFGA model: the core plus the modules' files.
func Model(mods []Wirable) ([]authz.ModelFile, error) {
	var files []authz.ModelFile
	for _, m := range mods {
		if f := m.FGA(); f != "" {
			files = append(files, authz.ModelFile{Name: m.Info().ID + ".fga", Contents: f})
		}
	}
	return files, nil
}

// Wire gives every module its services.
func Wire(mods []Wirable, pool *pgxpool.Pool, biz *business.Service) {
	for _, m := range mods {
		m.Wire(pool, biz)
	}
}
