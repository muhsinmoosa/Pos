// Package inventory keeps stock per store: levels, adjustments with a movement log, store prices.
package inventory

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/catalog"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/stock"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

type Service struct {
	pool *pgxpool.Pool
	biz  *business.Service
}

func NewService(pool *pgxpool.Pool, biz *business.Service) *Service {
	return &Service{pool: pool, biz: biz}
}

type Item struct {
	Product       catalog.Product `json:"product"`
	Quantity      float64         `json:"quantity"`
	ReorderLevel  float64         `json:"reorderLevel"`
	PriceOverride *int64          `json:"priceOverride"`
	ZonePrice     *int64          `json:"zonePrice"` // the store's price zone, null when none or not priced there
	UpdatedAt     *time.Time      `json:"updatedAt"`
	NextExpiry    *time.Time      `json:"nextExpiry"` // batch-tracked: the earliest expiry with stock
}

const itemSelect = `SELECT ` + catalog.ProductCols + `,
	COALESCE(i.quantity_milli, 0), COALESCE(i.reorder_milli, 0), i.price_override, zp.price, i.updated_at,
	(SELECT min(b.expires_on) FROM retail_batches b WHERE b.store_id = s.id AND b.product_id = p.id AND b.quantity_milli > 0)
	FROM stores s JOIN retail_products p ON p.business_id = s.business_id AND NOT p.archived
	LEFT JOIN retail_inventory i ON i.store_id = s.id AND i.product_id = p.id
	LEFT JOIN retail_store_zones sz ON sz.store_id = s.id LEFT JOIN retail_zone_prices zp ON zp.zone_id = sz.zone_id AND zp.product_id = p.id`

func scanItem(row pgx.Row) (Item, error) {
	var it Item
	var q, r int64
	var err error
	it.Product, err = catalog.ScanProduct(row, &q, &r, &it.PriceOverride, &it.ZonePrice, &it.UpdatedAt, &it.NextExpiry)
	it.Quantity, it.ReorderLevel = qty.FromMilli(q), qty.FromMilli(r)
	return it, err
}

// requireRead: managers (inventory) and anyone who sees the store's reports.
func (s *Service) requireRead(ctx context.Context, userID, storeID string) error {
	err := s.biz.RequireStore(ctx, userID, perm.CanManageInventory, storeID)
	if errors.Is(err, apperr.ErrForbidden) {
		return s.biz.RequireStore(ctx, userID, perm.CanViewReports, storeID)
	}
	return err
}

type ListQuery struct {
	Q        string
	LowStock bool
	Limit    int
	Offset   int
}

func (s *Service) List(ctx context.Context, userID, storeID string, q ListQuery) ([]Item, int, error) {
	if err := s.requireRead(ctx, userID, storeID); err != nil {
		return nil, 0, err
	}
	args := []any{storeID}
	where := ` WHERE s.id = $1`
	if q.Q != "" {
		args = append(args, "%"+strings.ToLower(strings.TrimSpace(q.Q))+"%")
		where += ` AND (lower(p.name) LIKE $2 OR lower(p.sku) LIKE $2 OR p.barcode LIKE $2)`
	}
	if q.LowStock {
		where += ` AND p.active AND COALESCE(i.quantity_milli, 0) <= COALESCE(i.reorder_milli, 0)`
	}
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM (`+itemSelect+where+`) x`, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	n := len(args)
	rows, err := s.pool.Query(ctx, itemSelect+where+` ORDER BY lower(p.name), p.id LIMIT $`+strconv.Itoa(n-1)+` OFFSET $`+strconv.Itoa(n), args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []Item{}
	for rows.Next() {
		it, err := scanItem(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, it)
	}
	return out, total, rows.Err()
}

func (s *Service) item(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, storeID, productID string) (Item, error) {
	it, err := scanItem(q.QueryRow(ctx, itemSelect+` WHERE s.id = $1 AND p.id = $2`, storeID, productID))
	if errors.Is(err, pgx.ErrNoRows) {
		return it, apperr.ErrNotFound
	}
	return it, err
}

type Adjustment struct {
	ProductID string   `json:"productId"`
	Change    *float64 `json:"change"` // + received, − damaged…
	SetTo     *float64 `json:"setTo"`  // a stock count: the new level
	Reason    string   `json:"reason"` // receive | count | damage | expired | return | correction
	Note      string   `json:"note"`
	// Batch-tracked products: stock received goes to the batch named here (created when new); stock taken out
	// comes from BatchID (an expired batch written off), else first expiry first.
	BatchID   string  `json:"batchId"`
	BatchNo   string  `json:"batchNo"`
	ExpiresOn *string `json:"expiresOn"` // YYYY-MM-DD
}

var reasons = map[string]bool{"receive": true, "count": true, "damage": true, "expired": true, "return": true, "correction": true}

// Adjust changes a product's stock in a store and logs the movement.
func (s *Service) Adjust(ctx context.Context, userID, storeID string, a Adjustment) (Item, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanManageInventory, storeID); err != nil {
		return Item{}, err
	}
	if !apperr.IsUUID(a.ProductID) {
		return Item{}, apperr.Invalidf("productId", "unknown product")
	}
	if !reasons[a.Reason] {
		return Item{}, apperr.Invalidf("reason", "receive, count, damage, expired, return or correction")
	}
	if a.BatchID != "" && !apperr.IsUUID(a.BatchID) {
		return Item{}, apperr.Invalidf("batchId", "unknown batch")
	}
	var expires *time.Time
	if a.ExpiresOn != nil && *a.ExpiresOn != "" {
		t, err := time.Parse("2006-01-02", *a.ExpiresOn)
		if err != nil {
			return Item{}, apperr.Invalidf("expiresOn", "YYYY-MM-DD")
		}
		expires = &t
	}
	if utf8.RuneCountInString(a.BatchNo) > 40 {
		return Item{}, apperr.Invalidf("batchNo", "up to 40 characters")
	}
	if (a.Change == nil) == (a.SetTo == nil) {
		return Item{}, apperr.Invalidf("change", "send either change or setTo")
	}
	if utf8.RuneCountInString(a.Note) > 500 {
		return Item{}, apperr.Invalidf("note", "too long")
	}
	var change, setTo int64
	var ok bool
	if a.Change != nil {
		if change, ok = qty.ToMilli(*a.Change); !ok || change == 0 {
			return Item{}, apperr.Invalidf("change", "a non-zero number with up to 3 decimals")
		}
		if (a.Reason == "damage" || a.Reason == "expired") && change > 0 {
			change = -change // damage and write-offs always remove stock
		}
	} else if setTo, ok = qty.ToMilli(*a.SetTo); !ok || setTo < 0 {
		return Item{}, apperr.Invalidf("setTo", "0 or more, up to 3 decimals")
	}
	var it Item
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := ensureRow(ctx, tx, storeID, a.ProductID); err != nil {
			return err
		}
		var current int64
		if err := tx.QueryRow(ctx, `SELECT quantity_milli FROM retail_inventory WHERE store_id = $1 AND product_id = $2 FOR UPDATE`,
			storeID, a.ProductID).Scan(&current); err != nil {
			return err
		}
		if a.SetTo != nil {
			change = setTo - current
		}
		if change != 0 {
			businessID, err := s.biz.StoreBusiness(ctx, storeID)
			if err != nil {
				return err
			}
			if _, err := stock.Apply(ctx, tx, stock.Move{StoreID: storeID, BusinessID: businessID, ProductID: a.ProductID, Change: change,
				Reason: a.Reason, Note: a.Note, UserID: userID, BatchID: a.BatchID, BatchNo: a.BatchNo, ExpiresOn: expires,
				ExpiredPolicy: "warn"}); err != nil {
				return err
			}
		}
		var err error
		it, err = s.item(ctx, tx, storeID, a.ProductID)
		return err
	})
	return it, err
}

// ensureRow creates the inventory row for a product of the store's business, or returns not found.
func ensureRow(ctx context.Context, tx pgx.Tx, storeID, productID string) error {
	tag, err := tx.Exec(ctx, `INSERT INTO retail_inventory (store_id, product_id, business_id)
		SELECT s.id, p.id, s.business_id FROM stores s JOIN retail_products p ON p.business_id = s.business_id AND NOT p.archived
		WHERE s.id = $1 AND p.id = $2
		ON CONFLICT (store_id, product_id) DO NOTHING`, storeID, productID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM retail_inventory WHERE store_id = $1 AND product_id = $2)`,
			storeID, productID).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return apperr.Invalidf("productId", "unknown product")
		}
	}
	return nil
}

type Settings struct {
	PriceOverride *int64  `json:"priceOverride"`
	ReorderLevel  float64 `json:"reorderLevel"`
}

// UpdateSettings sets the store price (null = zone or product price) and the reorder level. When the chain rules
// keep stores from setting prices, only head office may change the store price.
func (s *Service) UpdateSettings(ctx context.Context, userID, storeID, productID string, in Settings) (Item, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanManageInventory, storeID); err != nil {
		return Item{}, err
	}
	if !apperr.IsUUID(productID) {
		return Item{}, apperr.ErrNotFound
	}
	if in.PriceOverride != nil && *in.PriceOverride < 0 {
		return Item{}, apperr.Invalidf("priceOverride", "0 or more")
	}
	reorder, ok := qty.ToMilli(in.ReorderLevel)
	if !ok || reorder < 0 {
		return Item{}, apperr.Invalidf("reorderLevel", "0 or more, up to 3 decimals")
	}
	var it Item
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := ensureRow(ctx, tx, storeID, productID); err != nil {
			if _, ok := err.(*apperr.Invalid); ok {
				return apperr.ErrNotFound
			}
			return err
		}
		if err := s.checkStorePrice(ctx, tx, userID, storeID, productID, in.PriceOverride); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE retail_inventory SET price_override = $3, reorder_milli = $4, updated_at = now()
			WHERE store_id = $1 AND product_id = $2`, storeID, productID, in.PriceOverride, reorder); err != nil {
			return err
		}
		var err error
		it, err = s.item(ctx, tx, storeID, productID)
		return err
	})
	return it, err
}

type Movement struct {
	ID        string    `json:"id"`
	ProductID string    `json:"productId"`
	Change    float64   `json:"change"`
	Reason    string    `json:"reason"`
	Note      string    `json:"note"`
	SaleID    *string   `json:"saleId"`
	RefType   string    `json:"refType"` // grn, purchase_return, count, transfer, refund
	RefID     *string   `json:"refId"`
	BatchID   *string   `json:"batchId"`
	UserID    string    `json:"userId"`
	CreatedAt time.Time `json:"createdAt"`
}

// Movements lists the latest 200 stock changes of a product in a store.
func (s *Service) Movements(ctx context.Context, userID, storeID, productID string) ([]Movement, error) {
	if err := s.requireRead(ctx, userID, storeID); err != nil {
		return nil, err
	}
	if !apperr.IsUUID(productID) {
		return nil, apperr.ErrNotFound
	}
	rows, err := s.pool.Query(ctx, `SELECT id, product_id, change_milli, reason, note, sale_id, ref_type, ref_id, batch_id, user_id, created_at
		FROM retail_stock_movements WHERE store_id = $1 AND product_id = $2 ORDER BY created_at DESC LIMIT 200`, storeID, productID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Movement{}
	for rows.Next() {
		var m Movement
		var change int64
		if err := rows.Scan(&m.ID, &m.ProductID, &change, &m.Reason, &m.Note, &m.SaleID, &m.RefType, &m.RefID, &m.BatchID, &m.UserID, &m.CreatedAt); err != nil {
			return nil, err
		}
		m.Change = qty.FromMilli(change)
		out = append(out, m)
	}
	return out, rows.Err()
}

// checkStorePrice enforces the chain rules on a store price change (head office isn't bound by them).
func (s *Service) checkStorePrice(ctx context.Context, tx pgx.Tx, userID, storeID, productID string, price *int64) error {
	var current *int64
	if err := tx.QueryRow(ctx, `SELECT price_override FROM retail_inventory WHERE store_id = $1 AND product_id = $2`,
		storeID, productID).Scan(&current); err != nil {
		return err
	}
	if (current == nil && price == nil) || (current != nil && price != nil && *current == *price) {
		return nil
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return err
	}
	p, err := catalog.LoadChainPolicy(ctx, tx, bid)
	if err != nil || p.StorePrices || s.biz.RequireBusiness(ctx, userID, perm.CanManageChain, bid) == nil {
		return err
	}
	return apperr.Invalidf("priceOverride", "head office sets prices for every store")
}
