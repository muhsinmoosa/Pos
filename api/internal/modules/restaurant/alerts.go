package restaurant

import (
	"context"
	"strconv"

	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Alerts for the owner's dashboard (module.Alerter): ingredients at or below their reorder level, indents a central
// kitchen has to review or dispatch, and kitchen transfers an outlet has to receive. One alert per outlet and kind.
func (m *Module) Alerts(ctx context.Context, q module.Querier, f module.AlertFilter) ([]module.Alert, error) {
	var out []module.Alert
	stores := f.StoreIDs
	if len(stores) == 0 {
		stores = nil
	}

	low, err := module.AlertRows(ctx, q, `SELECT COALESCE(json_agg(json_build_object('storeId', store_id, 'count', n, 'urgent', urgent,
		'names', names)), '[]') FROM (
			SELECT s.store_id, count(*) AS n, count(*) FILTER (WHERE s.quantity_milli <= 0) AS urgent,
				(array_agg(g.name ORDER BY s.quantity_milli::numeric / s.reorder_milli, g.name))[1:3] AS names
			FROM restaurant_ingredient_stock s JOIN restaurant_ingredients g ON g.id = s.ingredient_id
			WHERE s.business_id = $1 AND s.reorder_milli > 0 AND s.quantity_milli <= s.reorder_milli AND NOT g.archived
				AND ($2::uuid[] IS NULL OR s.store_id = ANY($2))
			GROUP BY s.store_id) x`, f.BusinessID, stores)
	if err != nil {
		return nil, err
	}
	for _, r := range low {
		a := module.Alert{Module: "restaurant", Kind: "low_stock", Severity: module.SeverityWarning, StoreID: r.StoreID, Count: r.Count,
			Title: countOf(r.Count, "ingredient", "ingredients") + " at or below reorder level", Detail: module.AlertNames(r),
			Target: "restaurant.stock"}
		if r.Urgent > 0 {
			a.Severity = module.SeverityCritical
			a.Title += " (" + strconv.Itoa(r.Urgent) + " run out)"
		}
		out = append(out, a)
	}

	// Indents waiting at a central kitchen: to review (requested) or to dispatch (approved, urgent when needed by today).
	ind, err := module.AlertRows(ctx, q, `SELECT COALESCE(json_agg(json_build_object('storeId', store_id, 'count', n, 'urgent', urgent,
		'names', '[]'::json)), '[]') FROM (
			SELECT kitchen_id AS store_id, count(*) AS n, count(*) FILTER (WHERE needed_by <= $3::date) AS urgent
			FROM restaurant_indents WHERE business_id = $1 AND status IN ('requested', 'approved')
				AND ($2::uuid[] IS NULL OR kitchen_id = ANY($2))
			GROUP BY kitchen_id) x`, f.BusinessID, stores, f.Now.Format("2006-01-02"))
	if err != nil {
		return nil, err
	}
	for _, r := range ind {
		a := module.Alert{Module: "restaurant", Kind: "indents_pending", Severity: module.SeverityInfo, StoreID: r.StoreID, Count: r.Count,
			Title: countOf(r.Count, "indent", "indents") + " to review or dispatch", Target: "restaurant.indents"}
		if r.Urgent > 0 {
			a.Severity = module.SeverityWarning
			a.Detail = strconv.Itoa(r.Urgent) + " needed by today"
		}
		out = append(out, a)
	}

	// Kitchen transfers dispatched to an outlet and not received yet.
	tr, err := module.AlertRows(ctx, q, `SELECT COALESCE(json_agg(json_build_object('storeId', store_id, 'count', n, 'urgent', urgent,
		'names', '[]'::json)), '[]') FROM (
			SELECT to_store_id AS store_id, count(*) AS n, count(*) FILTER (WHERE created_at < $3::timestamptz - interval '1 day') AS urgent
			FROM restaurant_kitchen_transfers WHERE business_id = $1 AND status = 'dispatched'
				AND ($2::uuid[] IS NULL OR to_store_id = ANY($2))
			GROUP BY to_store_id) x`, f.BusinessID, stores, f.Now)
	if err != nil {
		return nil, err
	}
	for _, r := range tr {
		a := module.Alert{Module: "restaurant", Kind: "transfers_to_receive", Severity: module.SeverityInfo, StoreID: r.StoreID,
			Count: r.Count, Title: countOf(r.Count, "kitchen transfer", "kitchen transfers") + " to receive",
			Target: "restaurant.kitchen_transfers"}
		if r.Urgent > 0 {
			a.Severity = module.SeverityWarning
			a.Detail = strconv.Itoa(r.Urgent) + " dispatched more than a day ago"
		}
		out = append(out, a)
	}
	return out, nil
}

func countOf(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return strconv.Itoa(n) + " " + many
}
