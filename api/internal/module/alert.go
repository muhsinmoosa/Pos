package module

import (
	"context"
	"encoding/json"
	"strconv"
	"time"
)

// Alerter is optional: a module that can tell the owner something needs attention (stock below its reorder level,
// batches about to expire, goods waiting to be received…) lists Alerts. The core adds its own (customer dues,
// cash variance, many refunds) and serves them all on the dashboards (GET /businesses/:bid/alerts).
type Alerter interface {
	Alerts(ctx context.Context, q Querier, f AlertFilter) ([]Alert, error)
}

// AlertFilter: one business, optionally some of its stores, as of Now.
type AlertFilter struct {
	BusinessID string
	StoreIDs   []string // empty = all
	Now        time.Time
}

// Alert severities, most urgent first.
const (
	SeverityCritical = "critical"
	SeverityWarning  = "warning"
	SeverityInfo     = "info"
)

// Alert is one thing to look at, usually summarising several rows ("5 products below reorder level").
type Alert struct {
	Module   string `json:"module"`   // "core", "retail", "restaurant"
	Kind     string `json:"kind"`     // stable key, e.g. "low_stock"
	Severity string `json:"severity"` // critical | warning | info
	StoreID  string `json:"storeId"`  // "" for the whole business
	// StoreName is filled in by the core.
	StoreName string `json:"storeName"`
	Title     string `json:"title"`  // short: "5 products below reorder level"
	Detail    string `json:"detail"` // a few names or figures
	Count     int    `json:"count"`
	// Target says which screen shows the rows, for the apps to link to: "<module>.<screen>", e.g.
	// "retail.inventory", "retail.batches", "retail.transfers", "restaurant.stock", "restaurant.indents",
	// "restaurant.kitchen_transfers", "core.customers", "core.shifts", "core.audit".
	Target string `json:"target"`
}

// AlertRow is one store's summary from AlertRows.
type AlertRow struct {
	StoreID string   `json:"storeId"`
	Count   int      `json:"count"`
	Urgent  int      `json:"urgent"` // how many of them are the worse case (out of stock, expired, late…)
	Names   []string `json:"names"`  // a few examples
}

// AlertRows runs a query that returns one JSON array of {storeId, count, urgent, names} (built with json_agg, so
// a Querier's single row is enough) and decodes it.
func AlertRows(ctx context.Context, q Querier, sql string, args ...any) ([]AlertRow, error) {
	var raw []byte
	if err := q.QueryRow(ctx, sql, args...).Scan(&raw); err != nil {
		return nil, err
	}
	var out []AlertRow
	if len(raw) == 0 {
		return out, nil
	}
	return out, json.Unmarshal(raw, &out)
}

// AlertNames joins a few example names: "Milk, Bread, Eggs and 4 more".
func AlertNames(r AlertRow) string {
	s := ""
	for i, n := range r.Names {
		if i == 3 {
			break
		}
		if i > 0 {
			s += ", "
		}
		s += n
	}
	if more := r.Count - min(len(r.Names), 3); more > 0 && s != "" {
		s += " and " + strconv.Itoa(more) + " more"
	}
	return s
}
