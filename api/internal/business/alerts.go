package business

import (
	"context"
	"slices"
	"sort"
	"strconv"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Dashboard alerts: things the owner should look at, from the core (customer dues, cash variance at shift close,
// many refunds and voids today) and from every module that is on and implements module.Alerter.

// Core alert thresholds.
const (
	overdueDays       = 30  // a customer who owes money and hasn't paid anything for this long is overdue
	varianceBps       = 100 // a closed shift whose counted cash is off by more than 1% of the expected cash…
	varianceMinMinor  = 100 // …and by more than 100 minor units
	refundsAlertCount = 5   // this many refunds, voids or cancels audited at one store today
	alertMaxDuration  = 10 * time.Second
)

var severityRank = map[string]int{module.SeverityCritical: 0, module.SeverityWarning: 1, module.SeverityInfo: 2}

// Alerts lists what needs attention, most severe first. With storeID only that store's alerts (customer alerts are
// business-wide and come only without it). Needs can_view_reports on the business, or on that store.
func (s *Service) Alerts(ctx context.Context, userID, businessID, storeID string) ([]module.Alert, error) {
	var stores []string
	if storeID != "" {
		if err := s.RequireStore(ctx, userID, authz.CanViewReports, storeID); err != nil {
			return nil, err
		}
		if bid, err := s.StoreBusiness(ctx, storeID); err != nil || bid != businessID {
			return nil, apperr.ErrNotFound
		}
		stores = []string{storeID}
	} else if err := s.RequireBusiness(ctx, userID, authz.CanViewReports, businessID); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, alertMaxDuration)
	defer cancel()
	f := module.AlertFilter{BusinessID: businessID, StoreIDs: stores, Now: time.Now()}
	out, err := s.coreAlerts(ctx, f)
	if err != nil {
		return nil, err
	}
	enabled, err := s.enabledModules(ctx, businessID)
	if err != nil {
		return nil, err
	}
	for _, m := range s.reg.All() {
		a, ok := m.(module.Alerter)
		if !ok || !slices.Contains(enabled, m.Info().ID) {
			continue
		}
		l, err := a.Alerts(ctx, s.pool, f)
		if err != nil {
			return nil, err
		}
		out = append(out, l...)
	}
	names := map[string]string{}
	rows, err := s.pool.Query(ctx, `SELECT id, name FROM stores WHERE business_id = $1`, businessID)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			rows.Close()
			return nil, err
		}
		names[id] = name
	}
	rows.Close()
	for i := range out {
		out[i].StoreName = names[out[i].StoreID]
	}
	sort.SliceStable(out, func(i, j int) bool {
		if severityRank[out[i].Severity] != severityRank[out[j].Severity] {
			return severityRank[out[i].Severity] < severityRank[out[j].Severity]
		}
		return out[i].StoreName < out[j].StoreName
	})
	if out == nil {
		out = []module.Alert{}
	}
	return out, nil
}

func (s *Service) coreAlerts(ctx context.Context, f module.AlertFilter) ([]module.Alert, error) {
	var out []module.Alert
	stores := f.StoreIDs
	if len(stores) == 0 {
		stores = nil
		// Customers over their credit limit (urgent) or overdue.
		r, err := module.AlertRows(ctx, s.pool, `SELECT COALESCE(json_agg(json_build_object('storeId', '', 'count', n, 'urgent', urgent,
			'names', names)), '[]') FROM (
				SELECT count(*) AS n, count(*) FILTER (WHERE c.balance > c.credit_limit) AS urgent,
					(array_agg(c.name ORDER BY c.balance DESC))[1:3] AS names
				FROM customers c WHERE c.business_id = $1 AND NOT c.archived AND c.balance > 0 AND (c.balance > c.credit_limit
					OR (NOT EXISTS (SELECT 1 FROM customer_ledger l WHERE l.customer_id = c.id AND l.kind = 'payment'
							AND l.created_at > $2::timestamptz - make_interval(days => $3))
						AND EXISTS (SELECT 1 FROM customer_ledger l WHERE l.customer_id = c.id AND l.kind = 'charge'
							AND l.created_at <= $2::timestamptz - make_interval(days => $3))))
				HAVING count(*) > 0) x`, f.BusinessID, f.Now, overdueDays)
		if err != nil {
			return nil, err
		}
		for _, d := range r {
			if d.Urgent > 0 {
				out = append(out, module.Alert{Module: "core", Kind: "dues_over_limit", Severity: module.SeverityCritical, Count: d.Urgent,
					Title: countWord(d.Urgent, "customer owes", "customers owe") + " more than their credit limit", Target: "core.customers"})
			}
			if n := d.Count - d.Urgent; n > 0 {
				out = append(out, module.Alert{Module: "core", Kind: "dues_overdue", Severity: module.SeverityWarning, Count: n,
					Title:  countWord(n, "customer has", "customers have") + " dues with no payment for " + strconv.Itoa(overdueDays) + " days",
					Detail: "Largest balances: " + module.AlertNames(module.AlertRow{Count: d.Count, Names: d.Names}), Target: "core.customers"})
			}
		}
	}

	// Shifts closed in the last day with the counted cash off by more than the threshold.
	sh, err := module.AlertRows(ctx, s.pool, `SELECT COALESCE(json_agg(json_build_object('storeId', store_id, 'count', n, 'urgent', 0,
		'names', names)), '[]') FROM (
			SELECT sh.store_id, count(*) AS n, array_agg(sh.register || ': ' || (sh.counted_cash - sh.expected_cash)::text
				ORDER BY abs(sh.counted_cash - sh.expected_cash) DESC) AS names
			FROM shifts sh JOIN stores st ON st.id = sh.store_id
			WHERE st.business_id = $1 AND ($2::uuid[] IS NULL OR sh.store_id = ANY($2)) AND sh.closed_at > $3::timestamptz - interval '1 day'
				AND sh.counted_cash IS NOT NULL AND sh.expected_cash IS NOT NULL
				AND abs(sh.counted_cash - sh.expected_cash) > greatest($4::bigint, abs(sh.expected_cash) * $5 / 10000)
			GROUP BY sh.store_id) x`, f.BusinessID, stores, f.Now, varianceMinMinor, varianceBps)
	if err != nil {
		return nil, err
	}
	for _, r := range sh {
		out = append(out, module.Alert{Module: "core", Kind: "cash_variance", Severity: module.SeverityWarning, StoreID: r.StoreID, Count: r.Count,
			Title: countWord(r.Count, "shift", "shifts") + " closed with a cash difference", Detail: "Counted minus expected (minor units): " +
				module.AlertNames(r), Target: "core.shifts"})
	}

	// Refunds, voids and cancels audited today (in each store's time zone).
	rf, err := module.AlertRows(ctx, s.pool, `SELECT COALESCE(json_agg(json_build_object('storeId', store_id, 'count', n, 'urgent', 0,
		'names', '[]'::json)), '[]') FROM (
			SELECT a.store_id, count(*) AS n FROM audit_log a JOIN stores st ON st.id = a.store_id
			WHERE a.business_id = $1 AND ($2::uuid[] IS NULL OR a.store_id = ANY($2))
				AND a.created_at >= date_trunc('day', $3::timestamptz AT TIME ZONE st.timezone) AT TIME ZONE st.timezone
				AND (a.action LIKE '%refund%' OR a.action LIKE '%void%' OR a.action LIKE '%cancel%')
			GROUP BY a.store_id HAVING count(*) >= $4) x`, f.BusinessID, stores, f.Now, refundsAlertCount)
	if err != nil {
		return nil, err
	}
	for _, r := range rf {
		out = append(out, module.Alert{Module: "core", Kind: "many_refunds", Severity: module.SeverityWarning, StoreID: r.StoreID, Count: r.Count,
			Title: countWord(r.Count, "refund or void", "refunds and voids") + " today", Target: "core.audit"})
	}
	return out, nil
}

func countWord(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return strconv.Itoa(n) + " " + many
}
