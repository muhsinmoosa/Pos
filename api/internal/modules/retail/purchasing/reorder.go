package purchasing

import (
	"context"
	"math"
	"strings"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Suggestion is what to buy of a product: enough for CoverDays at the recent sales rate, never below the reorder
// level, less what is on hand and already on order.
type Suggestion struct {
	ProductID    string  `json:"productId"`
	Name         string  `json:"name"`
	Unit         string  `json:"unit"`
	Stock        float64 `json:"stock"`
	ReorderLevel float64 `json:"reorderLevel"`
	OnOrder      float64 `json:"onOrder"`
	Sold         float64 `json:"sold"`   // over the last Days days
	PerDay       float64 `json:"perDay"` // rounded to 3 decimals
	Suggested    float64 `json:"suggested"`
	Cost         int64   `json:"cost"`
	SupplierID   *string `json:"supplierId"` // who supplied it last
	SupplierName *string `json:"supplierName"`
}

type ReorderQuery struct {
	Days      int // sales history to look at (default 30)
	CoverDays int // how many days the order should last (default 14)
}

func (s *Service) Reorder(ctx context.Context, userID, storeID string, q ReorderQuery) ([]Suggestion, error) {
	if _, err := s.require(ctx, userID, storeID); err != nil {
		return nil, err
	}
	return s.suggestions(ctx, storeID, q)
}

func (s *Service) suggestions(ctx context.Context, storeID string, q ReorderQuery) ([]Suggestion, error) {
	if q.Days == 0 {
		q.Days = 30
	}
	if q.CoverDays == 0 {
		q.CoverDays = 14
	}
	if q.Days < 1 || q.Days > 365 {
		return nil, apperr.Invalidf("days", "1–365")
	}
	if q.CoverDays < 1 || q.CoverDays > 365 {
		return nil, apperr.Invalidf("coverDays", "1–365")
	}
	rows, err := s.pool.Query(ctx, `
		WITH sold AS (
			SELECT l.product_id, sum(l.quantity_milli - l.refunded_quantity_milli) AS milli
			FROM retail_sale_lines l JOIN retail_sales s ON s.id = l.sale_id
			WHERE s.store_id = $1 AND s.occurred_at >= now() - make_interval(days => $2) GROUP BY l.product_id),
		ordered AS (
			SELECT l.product_id, sum(GREATEST(l.quantity_milli - l.received_milli, 0)) AS milli
			FROM retail_purchase_order_lines l JOIN retail_purchase_orders o ON o.id = l.po_id
			WHERE o.store_id = $1 AND o.status IN ('draft', 'sent', 'partly_received') GROUP BY l.product_id),
		last_supplier AS (
			SELECT DISTINCT ON (l.product_id) l.product_id, g.supplier_id
			FROM retail_grn_lines l JOIN retail_grns g ON g.id = l.grn_id WHERE g.store_id = $1
			ORDER BY l.product_id, g.created_at DESC)
		SELECT p.id, p.name, p.unit, p.cost, COALESCE(i.quantity_milli, 0), COALESCE(i.reorder_milli, 0), COALESCE(o.milli, 0),
			COALESCE(sd.milli, 0), ls.supplier_id, su.name
		FROM stores st JOIN retail_products p ON p.business_id = st.business_id AND p.active AND jsonb_array_length(p.variant_options) = 0
		LEFT JOIN retail_inventory i ON i.store_id = st.id AND i.product_id = p.id
		LEFT JOIN sold sd ON sd.product_id = p.id
		LEFT JOIN ordered o ON o.product_id = p.id
		LEFT JOIN last_supplier ls ON ls.product_id = p.id
		LEFT JOIN suppliers su ON su.id = ls.supplier_id
		WHERE st.id = $1 AND (COALESCE(i.reorder_milli, 0) > 0 OR COALESCE(sd.milli, 0) > 0)
		ORDER BY lower(p.name)`, storeID, q.Days)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Suggestion{}
	for rows.Next() {
		var sg Suggestion
		var stock, reorder, ordered, sold int64
		if err := rows.Scan(&sg.ProductID, &sg.Name, &sg.Unit, &sg.Cost, &stock, &reorder, &ordered, &sold, &sg.SupplierID, &sg.SupplierName); err != nil {
			return nil, err
		}
		sold = max(sold, 0)
		perDay := float64(sold) / float64(q.Days) // thousandths per day
		target := max(reorder, int64(math.Ceil(perDay*float64(q.CoverDays))))
		need := target - stock - ordered
		if need <= 0 {
			continue
		}
		if sg.Unit == "each" {
			need = (need + 999) / 1000 * 1000 // whole items
		}
		sg.Stock, sg.ReorderLevel, sg.OnOrder, sg.Sold = qty.FromMilli(stock), qty.FromMilli(reorder), qty.FromMilli(ordered), qty.FromMilli(sold)
		sg.PerDay = math.Round(perDay) / 1000
		sg.Suggested = qty.FromMilli(need)
		out = append(out, sg)
	}
	return out, rows.Err()
}

type DraftInput struct {
	SupplierID string   `json:"supplierId"`
	ProductIDs []string `json:"productIds"` // default: the suggestions last bought from this supplier (or never bought)
	Days       int      `json:"days"`
	CoverDays  int      `json:"coverDays"`
}

// DraftFromSuggestions turns reorder suggestions into a draft purchase order.
func (s *Service) DraftFromSuggestions(ctx context.Context, userID, storeID string, in DraftInput) (PurchaseOrder, error) {
	if _, err := s.require(ctx, userID, storeID); err != nil {
		return PurchaseOrder{}, err
	}
	sgs, err := s.suggestions(ctx, storeID, ReorderQuery{Days: in.Days, CoverDays: in.CoverDays})
	if err != nil {
		return PurchaseOrder{}, err
	}
	want := map[string]bool{}
	for _, id := range in.ProductIDs {
		want[strings.ToLower(id)] = true
	}
	po := POInput{SupplierID: in.SupplierID, Note: "From reorder suggestions"}
	for _, sg := range sgs {
		pick := want[sg.ProductID]
		if len(want) == 0 {
			pick = sg.SupplierID == nil || strings.EqualFold(*sg.SupplierID, in.SupplierID)
		}
		if !pick {
			continue
		}
		cost := sg.Cost
		po.Lines = append(po.Lines, struct {
			ProductID string  `json:"productId"`
			Quantity  float64 `json:"quantity"`
			Cost      *int64  `json:"cost"`
		}{sg.ProductID, sg.Suggested, &cost})
	}
	if len(po.Lines) == 0 {
		return PurchaseOrder{}, apperr.Invalidf("productIds", "nothing to reorder")
	}
	return s.SavePurchaseOrder(ctx, userID, storeID, "", po)
}
