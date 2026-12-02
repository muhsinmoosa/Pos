package inventory

import (
	"context"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/settings"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Batch is stock of a batch-tracked product from one delivery.
type Batch struct {
	ID          string     `json:"id"`
	ProductID   string     `json:"productId"`
	ProductName string     `json:"productName"`
	BatchNo     string     `json:"batchNo"`
	ExpiresOn   *time.Time `json:"expiresOn"`
	Quantity    float64    `json:"quantity"`
	Cost        int64      `json:"cost"`
	Value       int64      `json:"value"`  // quantity × cost
	Status      string     `json:"status"` // ok | near_expiry | expired
	DaysLeft    *int       `json:"daysLeft"`
}

type BatchQuery struct {
	ProductID string
	Status    string // "" all with stock | near_expiry (expired included) | expired
}

// Batches lists a store's batches with stock: the near-expiry and expired report.
func (s *Service) Batches(ctx context.Context, userID, storeID string, q BatchQuery) ([]Batch, error) {
	if err := s.requireRead(ctx, userID, storeID); err != nil {
		return nil, err
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return nil, err
	}
	st, err := settings.Load(ctx, s.pool, businessID)
	if err != nil {
		return nil, err
	}
	args := []any{storeID, st.NearExpiryDays}
	where := ``
	if q.ProductID != "" {
		if !apperr.IsUUID(q.ProductID) {
			return nil, apperr.Invalidf("productId", "unknown product")
		}
		args = append(args, q.ProductID)
		where += ` AND b.product_id = $3`
	}
	switch q.Status {
	case "":
	case "near_expiry":
		where += ` AND b.expires_on < x.today + $2::int`
	case "expired":
		where += ` AND b.expires_on < x.today`
	default:
		return nil, apperr.Invalidf("status", "near_expiry or expired")
	}
	rows, err := s.pool.Query(ctx, `SELECT b.id, b.product_id, p.name, b.batch_no, b.expires_on, b.quantity_milli, b.cost, b.expires_on - x.today
		FROM retail_batches b JOIN retail_products p ON p.id = b.product_id
		CROSS JOIN (SELECT (now() AT TIME ZONE timezone)::date AS today FROM stores WHERE id = $1) x
		WHERE b.store_id = $1 AND b.quantity_milli > 0 AND $2::int >= 0`+where+`
		ORDER BY b.expires_on NULLS LAST, lower(p.name)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Batch{}
	for rows.Next() {
		var b Batch
		var milli int64
		if err := rows.Scan(&b.ID, &b.ProductID, &b.ProductName, &b.BatchNo, &b.ExpiresOn, &milli, &b.Cost, &b.DaysLeft); err != nil {
			return nil, err
		}
		b.Quantity = qty.FromMilli(milli)
		b.Value = qty.Amount(b.Cost, milli)
		b.Status = "ok"
		if b.DaysLeft != nil {
			if *b.DaysLeft < 0 {
				b.Status = "expired"
			} else if *b.DaysLeft < st.NearExpiryDays {
				b.Status = "near_expiry"
			}
		}
		out = append(out, b)
	}
	return out, rows.Err()
}
