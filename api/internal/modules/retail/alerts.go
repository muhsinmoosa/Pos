package retail

import (
	"context"
	"strconv"

	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Alerts for the owner's dashboard (module.Alerter): stock at or below its reorder level, batches expired or about
// to expire (the business's near-expiry days), and transfers waiting to be received. One alert per store and kind.
func (m *Module) Alerts(ctx context.Context, q module.Querier, f module.AlertFilter) ([]module.Alert, error) {
	var out []module.Alert
	stores := f.StoreIDs
	if len(stores) == 0 {
		stores = nil
	}

	low, err := module.AlertRows(ctx, q, `SELECT COALESCE(json_agg(json_build_object('storeId', store_id, 'count', n, 'urgent', urgent,
		'names', names)), '[]') FROM (
			SELECT i.store_id, count(*) AS n, count(*) FILTER (WHERE i.quantity_milli <= 0) AS urgent,
				(array_agg(p.name ORDER BY i.quantity_milli::numeric / i.reorder_milli, p.name))[1:3] AS names
			FROM retail_inventory i JOIN retail_products p ON p.id = i.product_id
			WHERE i.business_id = $1 AND i.reorder_milli > 0 AND i.quantity_milli <= i.reorder_milli AND p.active
				AND ($2::uuid[] IS NULL OR i.store_id = ANY($2))
			GROUP BY i.store_id) s`, f.BusinessID, stores)
	if err != nil {
		return nil, err
	}
	for _, r := range low {
		a := module.Alert{Module: "retail", Kind: "low_stock", Severity: module.SeverityWarning, StoreID: r.StoreID, Count: r.Count,
			Title: plural(r.Count, "product") + " at or below reorder level", Detail: module.AlertNames(r), Target: "retail.inventory"}
		if r.Urgent > 0 {
			a.Severity = module.SeverityCritical
			a.Title += " (" + strconv.Itoa(r.Urgent) + " out of stock)"
		}
		out = append(out, a)
	}

	// Batches: expired (urgent) or within the near-expiry window, with stock left.
	exp, err := module.AlertRows(ctx, q, `SELECT COALESCE(json_agg(json_build_object('storeId', store_id, 'count', n, 'urgent', urgent,
		'names', names)), '[]') FROM (
			SELECT b.store_id, count(*) AS n, count(*) FILTER (WHERE b.expires_on < $3::date) AS urgent,
				(array_agg(p.name ORDER BY b.expires_on, p.name))[1:3] AS names
			FROM retail_batches b JOIN retail_products p ON p.id = b.product_id
			LEFT JOIN retail_settings rs ON rs.business_id = b.business_id
			WHERE b.business_id = $1 AND b.quantity_milli > 0 AND b.expires_on IS NOT NULL
				AND b.expires_on <= $3::date + COALESCE(rs.near_expiry_days, 30)
				AND ($2::uuid[] IS NULL OR b.store_id = ANY($2))
			GROUP BY b.store_id) s`, f.BusinessID, stores, f.Now.Format("2006-01-02"))
	if err != nil {
		return nil, err
	}
	for _, r := range exp {
		if r.Urgent > 0 {
			out = append(out, module.Alert{Module: "retail", Kind: "expired_batches", Severity: module.SeverityCritical, StoreID: r.StoreID,
				Count: r.Urgent, Title: plural(r.Urgent, "batch") + " expired with stock left", Target: "retail.batches"})
		}
		if near := r.Count - r.Urgent; near > 0 {
			out = append(out, module.Alert{Module: "retail", Kind: "near_expiry", Severity: module.SeverityWarning, StoreID: r.StoreID,
				Count: near, Title: plural(near, "batch") + " expiring soon", Detail: module.AlertNames(r), Target: "retail.batches"})
		}
	}

	// Transfers on their way to a store; late after two days.
	tr, err := module.AlertRows(ctx, q, `SELECT COALESCE(json_agg(json_build_object('storeId', store_id, 'count', n, 'urgent', urgent,
		'names', '[]'::json)), '[]') FROM (
			SELECT to_store_id AS store_id, count(*) AS n, count(*) FILTER (WHERE sent_at < $3::timestamptz - interval '2 days') AS urgent
			FROM retail_transfers WHERE business_id = $1 AND status = 'in_transit' AND ($2::uuid[] IS NULL OR to_store_id = ANY($2))
			GROUP BY to_store_id) s`, f.BusinessID, stores, f.Now)
	if err != nil {
		return nil, err
	}
	for _, r := range tr {
		a := module.Alert{Module: "retail", Kind: "transfers_to_receive", Severity: module.SeverityInfo, StoreID: r.StoreID, Count: r.Count,
			Title: plural(r.Count, "transfer") + " to receive", Target: "retail.transfers"}
		if r.Urgent > 0 {
			a.Severity = module.SeverityWarning
			a.Detail = strconv.Itoa(r.Urgent) + " sent more than two days ago"
		}
		out = append(out, a)
	}
	return out, nil
}

func plural(n int, word string) string {
	s := strconv.Itoa(n) + " " + word
	if n != 1 {
		if word[len(word)-1] == 'h' {
			return s + "es"
		}
		return s + "s"
	}
	return s
}
