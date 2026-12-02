package sales

import (
	"context"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

type TopProduct struct {
	ProductID string  `json:"productId"`
	Name      string  `json:"name"`
	Quantity  float64 `json:"quantity"`
	Total     int64   `json:"total"`
}

type DailyReport struct {
	Date        string           `json:"date"`
	SalesCount  int              `json:"salesCount"`
	ItemsSold   float64          `json:"itemsSold"`
	Subtotal    int64            `json:"subtotal"`
	Discount    int64            `json:"discount"`
	Tax         int64            `json:"tax"`
	Total       int64            `json:"total"`
	Refunds     int64            `json:"refunds"`
	Net         int64            `json:"net"`
	ByMethod    map[string]int64 `json:"byMethod"`
	TopProducts []TopProduct     `json:"topProducts"`
}

// Daily sums a store's day (in the store's time zone): sales that happened that day, refunds made that day, money
// taken by payment method (cash net of change, minus refunds paid out that way).
func (s *Service) Daily(ctx context.Context, userID, storeID, date string) (DailyReport, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanViewReports, storeID); err != nil {
		return DailyReport{}, err
	}
	tz, err := s.storeTZ(ctx, storeID)
	if err != nil {
		return DailyReport{}, err
	}
	var day time.Time
	if date == "" {
		n := s.now().In(tz)
		day = time.Date(n.Year(), n.Month(), n.Day(), 0, 0, 0, 0, tz)
	} else if day, err = time.ParseInLocation("2006-01-02", date, tz); err != nil {
		return DailyReport{}, apperr.Invalidf("date", "YYYY-MM-DD")
	}
	from, to := day, day.AddDate(0, 0, 1)

	r := DailyReport{Date: day.Format("2006-01-02"), ByMethod: map[string]int64{"cash": 0, "card": 0, "upi": 0, "other": 0, "account": 0},
		TopProducts: []TopProduct{}}
	if err := s.pool.QueryRow(ctx, `SELECT count(*), COALESCE(sum(subtotal), 0), COALESCE(sum(discount), 0), COALESCE(sum(tax), 0),
		COALESCE(sum(total), 0) FROM retail_sales WHERE store_id = $1 AND occurred_at >= $2 AND occurred_at < $3`, storeID, from, to).
		Scan(&r.SalesCount, &r.Subtotal, &r.Discount, &r.Tax, &r.Total); err != nil {
		return r, err
	}
	var items int64
	if err := s.pool.QueryRow(ctx, `SELECT COALESCE(sum(l.quantity_milli), 0) FROM retail_sale_lines l JOIN retail_sales s ON s.id = l.sale_id
		WHERE s.store_id = $1 AND s.occurred_at >= $2 AND s.occurred_at < $3`, storeID, from, to).Scan(&items); err != nil {
		return r, err
	}
	r.ItemsSold = qty.FromMilli(items)

	rows, err := s.pool.Query(ctx, `SELECT p.method, sum(p.amount) FROM retail_sale_payments p JOIN retail_sales s ON s.id = p.sale_id
		WHERE s.store_id = $1 AND s.occurred_at >= $2 AND s.occurred_at < $3 GROUP BY p.method`, storeID, from, to)
	if err != nil {
		return r, err
	}
	for rows.Next() {
		var m string
		var a int64
		if err := rows.Scan(&m, &a); err != nil {
			rows.Close()
			return r, err
		}
		r.ByMethod[m] += a
	}
	rows.Close()
	var change int64
	if err := s.pool.QueryRow(ctx, `SELECT COALESCE(sum(change), 0) FROM retail_sales WHERE store_id = $1 AND occurred_at >= $2 AND occurred_at < $3`,
		storeID, from, to).Scan(&change); err != nil {
		return r, err
	}
	r.ByMethod["cash"] -= change

	// Refunds paid back by their method; the part of an exchange's return put toward the new sale cancels its
	// "exchange" payment.
	rows, err = s.pool.Query(ctx, `SELECT r.method, sum(r.amount), sum(r.credited) FROM retail_refunds r JOIN retail_sales s ON s.id = r.sale_id
		WHERE s.store_id = $1 AND r.created_at >= $2 AND r.created_at < $3 GROUP BY r.method`, storeID, from, to)
	if err != nil {
		return r, err
	}
	for rows.Next() {
		var m string
		var a, credited int64
		if err := rows.Scan(&m, &a, &credited); err != nil {
			rows.Close()
			return r, err
		}
		r.ByMethod[m] -= a - credited
		if credited > 0 {
			r.ByMethod["exchange"] -= credited
		}
		r.Refunds += a
	}
	rows.Close()
	if r.ByMethod["exchange"] == 0 {
		delete(r.ByMethod, "exchange")
	}
	r.Net = r.Total - r.Refunds

	rows, err = s.pool.Query(ctx, `SELECT l.product_id, max(l.name), sum(l.quantity_milli), sum(l.total)
		FROM retail_sale_lines l JOIN retail_sales s ON s.id = l.sale_id
		WHERE s.store_id = $1 AND s.occurred_at >= $2 AND s.occurred_at < $3
		GROUP BY l.product_id ORDER BY sum(l.total) DESC LIMIT 10`, storeID, from, to)
	if err != nil {
		return r, err
	}
	defer rows.Close()
	for rows.Next() {
		var t TopProduct
		var m int64
		if err := rows.Scan(&t.ProductID, &t.Name, &m, &t.Total); err != nil {
			return r, err
		}
		t.Quantity = qty.FromMilli(m)
		r.TopProducts = append(r.TopProducts, t)
	}
	return r, rows.Err()
}
