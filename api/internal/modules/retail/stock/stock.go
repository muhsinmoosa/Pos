// Package stock moves retail stock: the per-store level, the movement log, batches (first expiry first out) and the
// per-store document numbering every retail document uses. Everything runs inside the caller's transaction.
package stock

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

var series = map[string]string{
	"sale": "next_sale_no", "refund": "next_refund_no", "po": "next_po_no", "grn": "next_grn_no",
	"return": "next_return_no", "count": "next_count_no", "transfer": "next_transfer_no",
}

// Next takes the next number of a store's series (sale, refund, po, grn, return, count, transfer). It locks the
// store's counter row until the transaction ends, so numbers are given out one at a time.
func Next(ctx context.Context, tx pgx.Tx, storeID, name string) (int64, error) {
	col, ok := series[name]
	if !ok {
		return 0, fmt.Errorf("unknown series %q", name)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO retail_store_counters (store_id) VALUES ($1) ON CONFLICT (store_id) DO NOTHING`, storeID); err != nil {
		return 0, err
	}
	var n int64
	err := tx.QueryRow(ctx, `UPDATE retail_store_counters SET `+col+` = `+col+` + 1 WHERE store_id = $1 RETURNING `+col+` - 1`, storeID).Scan(&n)
	return n, err
}

// Move is one change to a product's stock in a store.
type Move struct {
	StoreID, BusinessID, ProductID string
	Change                         int64 // thousandths; > 0 comes in
	Reason                         string
	Note                           string
	SaleID                         string // retail_sales row behind a sale or refund
	RefType, RefID                 string // other documents: grn, purchase_return, count, transfer
	UserID                         string

	// Batch-tracked products only. Stock coming in goes to BatchID, else to the batch named BatchNo/ExpiresOn
	// (created when new; cost is its unit cost). Stock going out comes from BatchID, else first expiry first out.
	BatchID   string
	BatchNo   string
	ExpiresOn *time.Time
	Cost      int64
	// Going out, when the unexpired batches aren't enough: "block" refuses to take expired stock, "warn" takes it.
	ExpiredPolicy string
}

// Alloc is what a move took from or put into one batch.
type Alloc struct {
	BatchID   string     `json:"batchId"`
	BatchNo   string     `json:"batchNo"`
	ExpiresOn *time.Time `json:"expiresOn"`
	Milli     int64      `json:"-"`
	Cost      int64      `json:"cost"`
	Expired   bool       `json:"expired"`
}

// ErrExpired: only expired stock is left of a product and the business blocks selling it.
type ErrExpired struct{ Product string }

func (e *ErrExpired) Error() string { return e.Product + ": only expired stock left" }

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// Apply changes the stock level, logs the movement and, for batch-tracked products, the batches.
func Apply(ctx context.Context, tx pgx.Tx, m Move) ([]Alloc, error) {
	if m.Change == 0 {
		return nil, nil
	}
	var tracked bool
	var name string
	if err := tx.QueryRow(ctx, `SELECT track_batches, name FROM retail_products WHERE id = $1 AND business_id = $2`,
		m.ProductID, m.BusinessID).Scan(&tracked, &name); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, apperr.Invalidf("productId", "unknown product")
		}
		return nil, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO retail_inventory (store_id, product_id, business_id, quantity_milli) VALUES ($1, $2, $3, $4)
		ON CONFLICT (store_id, product_id) DO UPDATE SET quantity_milli = retail_inventory.quantity_milli + EXCLUDED.quantity_milli, updated_at = now()`,
		m.StoreID, m.ProductID, m.BusinessID, m.Change); err != nil {
		return nil, err
	}
	var allocs []Alloc
	var err error
	if tracked {
		if m.Change > 0 {
			allocs, err = putIn(ctx, tx, m)
		} else {
			allocs, err = takeOut(ctx, tx, m, name)
		}
		if err != nil {
			return nil, err
		}
	}
	logged := int64(0)
	for _, a := range allocs {
		if err := logMove(ctx, tx, m, a.Milli, a.BatchID); err != nil {
			return nil, err
		}
		logged += a.Milli
	}
	if rest := m.Change - logged; rest != 0 {
		if err := logMove(ctx, tx, m, rest, ""); err != nil {
			return nil, err
		}
	}
	return allocs, nil
}

func logMove(ctx context.Context, tx pgx.Tx, m Move, change int64, batchID string) error {
	_, err := tx.Exec(ctx, `INSERT INTO retail_stock_movements (store_id, product_id, change_milli, reason, note, sale_id, ref_type, ref_id,
		batch_id, user_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, m.StoreID, m.ProductID, change, m.Reason,
		strings.TrimSpace(m.Note), nullable(m.SaleID), m.RefType, nullable(m.RefID), nullable(batchID), m.UserID)
	return err
}

func putIn(ctx context.Context, tx pgx.Tx, m Move) ([]Alloc, error) {
	a := Alloc{Milli: m.Change}
	var err error
	if m.BatchID != "" {
		err = tx.QueryRow(ctx, `UPDATE retail_batches SET quantity_milli = quantity_milli + $4 WHERE id = $1 AND store_id = $2 AND product_id = $3
			RETURNING id, batch_no, expires_on`, m.BatchID, m.StoreID, m.ProductID, m.Change).Scan(&a.BatchID, &a.BatchNo, &a.ExpiresOn)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, apperr.Invalidf("batchId", "unknown batch")
		}
	} else {
		err = tx.QueryRow(ctx, `INSERT INTO retail_batches (business_id, store_id, product_id, batch_no, expires_on, quantity_milli, cost)
			VALUES ($1, $2, $3, $4, $5, $6, $7)
			ON CONFLICT (store_id, product_id, batch_no, COALESCE(expires_on, 'infinity'::date))
			DO UPDATE SET quantity_milli = retail_batches.quantity_milli + EXCLUDED.quantity_milli,
				cost = CASE WHEN EXCLUDED.cost > 0 THEN EXCLUDED.cost ELSE retail_batches.cost END
			RETURNING id, batch_no, expires_on`, m.BusinessID, m.StoreID, m.ProductID, strings.TrimSpace(m.BatchNo), m.ExpiresOn,
			m.Change, m.Cost).Scan(&a.BatchID, &a.BatchNo, &a.ExpiresOn)
	}
	if err != nil {
		return nil, err
	}
	return []Alloc{a}, nil
}

// takeOut takes stock from the batches: the given one, else unexpired ones by earliest expiry, then (policy
// allowing) expired ones. Whatever the batches can't cover goes out unbatched (stock may go negative).
func takeOut(ctx context.Context, tx pgx.Tx, m Move, name string) ([]Alloc, error) {
	need := -m.Change
	args := []any{m.StoreID, m.ProductID}
	where := ``
	if m.BatchID != "" {
		args = append(args, m.BatchID)
		where = ` AND b.id = $3`
	}
	rows, err := tx.Query(ctx, `SELECT b.id, b.batch_no, b.expires_on, b.quantity_milli, b.cost,
		b.expires_on IS NOT NULL AND b.expires_on < (now() AT TIME ZONE st.timezone)::date
		FROM retail_batches b JOIN stores st ON st.id = b.store_id
		WHERE b.store_id = $1 AND b.product_id = $2 AND b.quantity_milli > 0`+where+`
		ORDER BY b.expires_on NULLS LAST, b.created_at, b.id FOR UPDATE OF b`, args...)
	if err != nil {
		return nil, err
	}
	type batch struct {
		Alloc
		have int64
	}
	var fresh, expired []batch
	for rows.Next() {
		var b batch
		if err := rows.Scan(&b.BatchID, &b.BatchNo, &b.ExpiresOn, &b.have, &b.Cost, &b.Expired); err != nil {
			rows.Close()
			return nil, err
		}
		if b.Expired && m.BatchID == "" {
			expired = append(expired, b)
		} else {
			fresh = append(fresh, b)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	var freshQty int64
	for _, b := range fresh {
		freshQty += b.have
	}
	use := fresh
	if freshQty < need && len(expired) > 0 {
		if m.ExpiredPolicy == "block" {
			return nil, &ErrExpired{Product: name}
		}
		use = append(use, expired...)
	}
	var out []Alloc
	for _, b := range use {
		if need == 0 {
			break
		}
		take := min(need, b.have)
		need -= take
		if _, err := tx.Exec(ctx, `UPDATE retail_batches SET quantity_milli = quantity_milli - $2 WHERE id = $1`, b.BatchID, take); err != nil {
			return nil, err
		}
		a := b.Alloc
		a.Milli = -take
		out = append(out, a)
	}
	return out, nil
}

// Describe formats a quantity for messages.
func Describe(milli int64) string { return fmt.Sprint(qty.FromMilli(milli)) }
