package inventory

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/catalog"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/settings"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/stock"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Stock counts: a manager opens a count, staff scan what is on the shelves (anyone who sells may count), the
// variance report compares counted with what the system expected, and applying it posts the differences.

type CountLine struct {
	ProductID     string    `json:"productId"`
	Name          string    `json:"name"`
	Unit          string    `json:"unit"`
	Expected      float64   `json:"expected"` // stock when the product was first counted
	Counted       float64   `json:"counted"`
	Variance      float64   `json:"variance"`      // counted − expected
	VarianceValue int64     `json:"varianceValue"` // at cost
	UpdatedAt     time.Time `json:"updatedAt"`
}

type Count struct {
	ID            string      `json:"id"`
	StoreID       string      `json:"storeId"`
	Number        int64       `json:"number"`
	Name          string      `json:"name"`
	Status        string      `json:"status"` // open | applied | cancelled
	CreatedBy     string      `json:"createdBy"`
	CreatedAt     time.Time   `json:"createdAt"`
	AppliedAt     *time.Time  `json:"appliedAt"`
	LinesCounted  int         `json:"linesCounted"`
	VarianceValue int64       `json:"varianceValue"`
	Lines         []CountLine `json:"lines,omitempty"`
}

const countSelect = `SELECT c.id, c.store_id, c.number, c.name, c.status, c.created_by, c.created_at, c.applied_at,
	(SELECT count(*) FROM retail_count_lines l WHERE l.count_id = c.id),
	(SELECT COALESCE(sum(round((l.counted_milli - l.expected_milli)::numeric * l.unit_cost / 1000)), 0)::bigint FROM retail_count_lines l WHERE l.count_id = c.id)
	FROM retail_counts c`

func scanCount(row pgx.Row) (Count, error) {
	var c Count
	err := row.Scan(&c.ID, &c.StoreID, &c.Number, &c.Name, &c.Status, &c.CreatedBy, &c.CreatedAt, &c.AppliedAt, &c.LinesCounted, &c.VarianceValue)
	return c, err
}

func (s *Service) Counts(ctx context.Context, userID, storeID string) ([]Count, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, countSelect+` WHERE c.store_id = $1 ORDER BY c.created_at DESC LIMIT 100`, storeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Count{}
	for rows.Next() {
		c, err := scanCount(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Service) OpenCount(ctx context.Context, userID, storeID, name string) (Count, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanManageInventory, storeID); err != nil {
		return Count{}, err
	}
	name = strings.TrimSpace(name)
	if utf8.RuneCountInString(name) > 80 {
		return Count{}, apperr.Invalidf("name", "up to 80 characters")
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Count{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		n, err := stock.Next(ctx, tx, storeID, "count")
		if err != nil {
			return err
		}
		return tx.QueryRow(ctx, `INSERT INTO retail_counts (business_id, store_id, number, name, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
			businessID, storeID, n, name, userID).Scan(&id)
	})
	if err != nil {
		return Count{}, err
	}
	return s.count(ctx, storeID, id)
}

func (s *Service) count(ctx context.Context, storeID, id string) (Count, error) {
	if !apperr.IsUUID(id) {
		return Count{}, apperr.ErrNotFound
	}
	c, err := scanCount(s.pool.QueryRow(ctx, countSelect+` WHERE c.id = $1 AND c.store_id = $2`, id, storeID))
	if errors.Is(err, pgx.ErrNoRows) {
		return c, apperr.ErrNotFound
	}
	if err != nil {
		return c, err
	}
	rows, err := s.pool.Query(ctx, `SELECT l.product_id, p.name, p.unit, l.expected_milli, l.counted_milli, l.unit_cost, l.updated_at
		FROM retail_count_lines l JOIN retail_products p ON p.id = l.product_id WHERE l.count_id = $1
		ORDER BY abs(l.counted_milli - l.expected_milli) * GREATEST(l.unit_cost, 1) DESC, lower(p.name)`, id)
	if err != nil {
		return c, err
	}
	defer rows.Close()
	c.Lines = []CountLine{}
	for rows.Next() {
		var l CountLine
		var exp, cnt, cost int64
		if err := rows.Scan(&l.ProductID, &l.Name, &l.Unit, &exp, &cnt, &cost, &l.UpdatedAt); err != nil {
			return c, err
		}
		l.Expected, l.Counted, l.Variance = qty.FromMilli(exp), qty.FromMilli(cnt), qty.FromMilli(cnt-exp)
		l.VarianceValue = qty.Amount(cost, cnt-exp)
		c.Lines = append(c.Lines, l)
	}
	return c, rows.Err()
}

// GetCount is a count with its lines: the variance report.
func (s *Service) GetCount(ctx context.Context, userID, storeID, id string) (Count, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return Count{}, err
	}
	return s.count(ctx, storeID, id)
}

// CountInput records a count: a scanned code (packs count as their size, scale labels as their weight) or a
// product. Quantity is added to what was counted, or replaces it with Set.
type CountInput struct {
	Code      string   `json:"code"`
	ProductID string   `json:"productId"`
	Quantity  *float64 `json:"quantity"` // default 1 (or the label's weight)
	Set       bool     `json:"set"`
}

func (s *Service) CountItem(ctx context.Context, userID, storeID, id string, in CountInput) (CountLine, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return CountLine{}, err
	}
	if !apperr.IsUUID(id) {
		return CountLine{}, apperr.ErrNotFound
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return CountLine{}, err
	}
	productID := strings.ToLower(in.ProductID)
	per := int64(1000)
	if in.Code != "" {
		st, err := settings.Load(ctx, s.pool, businessID)
		if err != nil {
			return CountLine{}, err
		}
		r, err := catalog.Resolve(ctx, s.pool, businessID, st.Scale, in.Code)
		if errors.Is(err, apperr.ErrNotFound) {
			return CountLine{}, apperr.Invalidf("code", "unknown code")
		}
		if err != nil {
			return CountLine{}, err
		}
		productID = r.ProductID
		if m, ok := qty.ToMilli(r.Quantity); ok && m > 0 {
			per = m
		}
	} else if !apperr.IsUUID(productID) {
		return CountLine{}, apperr.Invalidf("productId", "unknown product")
	}
	amount := per
	if in.Quantity != nil {
		m, ok := qty.ToMilli(*in.Quantity)
		if !ok || m < 0 || (m == 0 && !in.Set) {
			return CountLine{}, apperr.Invalidf("quantity", "0 or more, up to 3 decimals")
		}
		amount = m * per / 1000
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var status string
		err := tx.QueryRow(ctx, `SELECT status FROM retail_counts WHERE id = $1 AND store_id = $2 FOR UPDATE`, id, storeID).Scan(&status)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		if status != "open" {
			return &apperr.Conflict{Field: "status", Message: "this count is " + status}
		}
		tag, err := tx.Exec(ctx, `INSERT INTO retail_count_lines (count_id, product_id, expected_milli, counted_milli, unit_cost)
			SELECT $1, p.id, COALESCE(i.quantity_milli, 0), $4, p.cost FROM retail_products p
			LEFT JOIN retail_inventory i ON i.store_id = $3 AND i.product_id = p.id
			WHERE p.id = $2 AND p.business_id = $5 AND NOT p.archived
			ON CONFLICT (count_id, product_id) DO UPDATE SET
				counted_milli = CASE WHEN $6 THEN EXCLUDED.counted_milli ELSE retail_count_lines.counted_milli + EXCLUDED.counted_milli END,
				updated_at = now()`, id, productID, storeID, amount, businessID, in.Set)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return apperr.Invalidf("productId", "unknown product")
		}
		return nil
	})
	if err != nil {
		return CountLine{}, err
	}
	c, err := s.count(ctx, storeID, id)
	for _, l := range c.Lines {
		if l.ProductID == productID {
			return l, err
		}
	}
	return CountLine{}, err
}

// ApplyCount posts each counted product's variance as a "count" movement and closes the count.
func (s *Service) ApplyCount(ctx context.Context, userID, storeID, id string) (Count, error) {
	return s.closeCount(ctx, userID, storeID, id, "applied")
}

func (s *Service) CancelCount(ctx context.Context, userID, storeID, id string) (Count, error) {
	return s.closeCount(ctx, userID, storeID, id, "cancelled")
}

func (s *Service) closeCount(ctx context.Context, userID, storeID, id, to string) (Count, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanManageInventory, storeID); err != nil {
		return Count{}, err
	}
	if !apperr.IsUUID(id) {
		return Count{}, apperr.ErrNotFound
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var status, businessID string
		var number int64
		err := tx.QueryRow(ctx, `SELECT status, business_id, number FROM retail_counts WHERE id = $1 AND store_id = $2 FOR UPDATE`, id, storeID).
			Scan(&status, &businessID, &number)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		if status != "open" {
			return &apperr.Conflict{Field: "status", Message: "this count is " + status}
		}
		if to == "applied" {
			type v struct {
				product string
				change  int64
			}
			var changes []v
			rows, err := tx.Query(ctx, `SELECT product_id, counted_milli - expected_milli FROM retail_count_lines
				WHERE count_id = $1 AND counted_milli <> expected_milli`, id)
			if err != nil {
				return err
			}
			for rows.Next() {
				var x v
				if err := rows.Scan(&x.product, &x.change); err != nil {
					rows.Close()
					return err
				}
				changes = append(changes, x)
			}
			rows.Close()
			for _, x := range changes {
				if _, err := stock.Apply(ctx, tx, stock.Move{StoreID: storeID, BusinessID: businessID, ProductID: x.product, Change: x.change,
					Reason: "count", Note: fmt.Sprintf("Count %d", number), RefType: "count", RefID: id, UserID: userID, ExpiredPolicy: "warn"}); err != nil {
					return err
				}
			}
		}
		_, err = tx.Exec(ctx, `UPDATE retail_counts SET status = $2, applied_by = $3, applied_at = now() WHERE id = $1`, id, to, userID)
		return err
	})
	if err != nil {
		return Count{}, err
	}
	return s.count(ctx, storeID, id)
}
