package channels

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// menuDebounce delays automatic menu pushes so a burst of changes goes out as one update.
const menuDebounce = 60 * time.Second

type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func (s *Service) enqueue(ctx context.Context, q execer, connID, kind string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = q.Exec(ctx, `INSERT INTO channel_jobs (connection_id, kind, payload) VALUES ($1, $2, $3)`, connID, kind, raw)
	return err
}

// enqueueMenu queues a menu push unless one is already waiting (that one will send the latest menu).
func (s *Service) enqueueMenu(ctx context.Context, q execer, connID string, delay time.Duration) error {
	_, err := q.Exec(ctx, `INSERT INTO channel_jobs (connection_id, kind, run_after) VALUES ($1, 'menu', now() + $2::interval)
		ON CONFLICT (connection_id) WHERE kind = 'menu' AND attempts = 0 AND done_at IS NULL AND NOT failed DO NOTHING`,
		connID, fmt.Sprintf("%d seconds", int(delay.Seconds())))
	return err
}

// ChannelItem is a product with its online settings in one store.
type ChannelItem struct {
	ProductID string  `json:"productId"`
	Name      string  `json:"name"`
	SKU       string  `json:"sku"`
	Category  string  `json:"category"`
	Price     int64   `json:"price"` // store price
	Active    bool    `json:"active"`
	Quantity  float64 `json:"quantity"`
	Listed    bool    `json:"listed"`
	Available bool    `json:"available"`
	SyncStock bool    `json:"syncStock"`
	InStock   bool    `json:"inStock"` // what customers see: available, active, and in stock when syncing stock
}

type ItemQuery struct {
	Q             string
	ListedOnly    bool
	Limit, Offset int
}

// inStockExpr: whether an item can be ordered online now.
const inStockExpr = `(COALESCE(ci.available, true) AND p.active AND (NOT COALESCE(ci.sync_stock, true) OR COALESCE(i.quantity_milli, 0) > 0))`

// Items lists the store's products with their online settings.
func (s *Service) Items(ctx context.Context, userID, storeID string, q ItemQuery) ([]ChannelItem, int, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanManageInventory, storeID); err != nil {
		return nil, 0, err
	}
	args := []any{storeID}
	where := ` WHERE s.id = $1`
	if t := strings.TrimSpace(q.Q); t != "" {
		args = append(args, "%"+strings.ToLower(t)+"%")
		where += fmt.Sprintf(` AND (lower(p.name) LIKE $%d OR lower(p.sku) LIKE $%d)`, len(args), len(args))
	}
	if q.ListedOnly {
		where += ` AND ci.listed`
	}
	from := ` FROM stores s JOIN products p ON p.business_id = s.business_id AND NOT p.archived
		LEFT JOIN categories c ON c.id = p.category_id
		LEFT JOIN inventory i ON i.store_id = s.id AND i.product_id = p.id
		LEFT JOIN channel_items ci ON ci.store_id = s.id AND ci.product_id = p.id`
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*)`+from+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, `SELECT p.id, p.name, p.sku, COALESCE(c.name, ''), COALESCE(i.price_override, p.price), p.active,
		COALESCE(i.quantity_milli, 0), COALESCE(ci.listed, false), COALESCE(ci.available, true), COALESCE(ci.sync_stock, true), `+inStockExpr+
		from+where+fmt.Sprintf(` ORDER BY COALESCE(ci.listed, false) DESC, lower(p.name) LIMIT $%d OFFSET $%d`, len(args)-1, len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []ChannelItem{}
	for rows.Next() {
		var it ChannelItem
		var milli int64
		if err := rows.Scan(&it.ProductID, &it.Name, &it.SKU, &it.Category, &it.Price, &it.Active, &milli, &it.Listed,
			&it.Available, &it.SyncStock, &it.InStock); err != nil {
			return nil, 0, err
		}
		it.Quantity = qty.FromMilli(milli)
		out = append(out, it)
	}
	return out, total, rows.Err()
}

// ItemInput changes a product's online settings; nil fields are kept.
type ItemInput struct {
	Listed    *bool `json:"listed"`
	Available *bool `json:"available"`
	SyncStock *bool `json:"syncStock"`
}

// UpdateItem lists or unlists a product online, or switches it sold out. Listing changes update the menu (after a
// short delay, so several changes go out together); availability changes go out on the next sync.
func (s *Service) UpdateItem(ctx context.Context, userID, storeID, productID string, in ItemInput) (ChannelItem, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanManageInventory, storeID); err != nil {
		return ChannelItem{}, err
	}
	if !apperr.IsUUID(productID) {
		return ChannelItem{}, apperr.ErrNotFound
	}
	productID = strings.ToLower(productID)
	var listingChanged bool
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var wasListed bool
		err := tx.QueryRow(ctx, `INSERT INTO channel_items (store_id, product_id, business_id)
			SELECT s.id, p.id, s.business_id FROM stores s JOIN products p ON p.business_id = s.business_id AND NOT p.archived
			WHERE s.id = $1 AND p.id = $2
			ON CONFLICT (store_id, product_id) DO UPDATE SET updated_at = now()
			RETURNING listed`, storeID, productID).Scan(&wasListed)
		if err == pgx.ErrNoRows {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE channel_items SET listed = COALESCE($3, listed), available = COALESCE($4, available),
			sync_stock = COALESCE($5, sync_stock), updated_at = now() WHERE store_id = $1 AND product_id = $2`,
			storeID, productID, in.Listed, in.Available, in.SyncStock); err != nil {
			return err
		}
		listingChanged = in.Listed != nil && *in.Listed != wasListed
		if listingChanged {
			rows, err := tx.Query(ctx, `SELECT id FROM channel_connections WHERE store_id = $1 AND enabled`, storeID)
			if err != nil {
				return err
			}
			ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
			if err != nil {
				return err
			}
			for _, id := range ids {
				if err := s.enqueueMenu(ctx, tx, id, menuDebounce); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		return ChannelItem{}, err
	}
	if !listingChanged {
		if err := s.ReconcileStore(ctx, storeID); err != nil {
			return ChannelItem{}, err
		}
	}
	return s.item(ctx, storeID, productID)
}

func (s *Service) item(ctx context.Context, storeID, productID string) (ChannelItem, error) {
	var it ChannelItem
	var milli int64
	err := s.pool.QueryRow(ctx, `SELECT p.id, p.name, p.sku, COALESCE(c.name, ''), COALESCE(i.price_override, p.price), p.active,
		COALESCE(i.quantity_milli, 0), COALESCE(ci.listed, false), COALESCE(ci.available, true), COALESCE(ci.sync_stock, true), `+inStockExpr+`
		FROM stores s JOIN products p ON p.business_id = s.business_id AND NOT p.archived
		LEFT JOIN categories c ON c.id = p.category_id
		LEFT JOIN inventory i ON i.store_id = s.id AND i.product_id = p.id
		LEFT JOIN channel_items ci ON ci.store_id = s.id AND ci.product_id = p.id
		WHERE s.id = $1 AND p.id = $2`, storeID, productID).
		Scan(&it.ProductID, &it.Name, &it.SKU, &it.Category, &it.Price, &it.Active, &milli, &it.Listed, &it.Available,
			&it.SyncStock, &it.InStock)
	if err == pgx.ErrNoRows {
		return it, apperr.ErrNotFound
	}
	it.Quantity = qty.FromMilli(milli)
	return it, err
}

// buildMenu reads a store's online menu: listed, active products at the store price.
func (s *Service) buildMenu(ctx context.Context, c Conn) (Menu, error) {
	var m Menu
	if err := s.pool.QueryRow(ctx, `SELECT currency, prices_include_tax FROM businesses WHERE id = $1`, c.BusinessID).
		Scan(&m.Currency, &m.PricesIncludeTax); err != nil {
		return m, err
	}
	rows, err := s.pool.Query(ctx, `SELECT p.id, p.name, p.sku, COALESCE(c.id::text, 'uncategorized'), COALESCE(c.name, 'Other'),
		COALESCE(i.price_override, p.price), p.tax_rate_bps, `+inStockExpr+`
		FROM channel_items ci JOIN products p ON p.id = ci.product_id AND p.active AND NOT p.archived
		LEFT JOIN categories c ON c.id = p.category_id
		LEFT JOIN inventory i ON i.store_id = ci.store_id AND i.product_id = ci.product_id
		WHERE ci.store_id = $1 AND ci.listed ORDER BY lower(COALESCE(c.name, 'zzz')), lower(p.name)`, c.StoreID)
	if err != nil {
		return m, err
	}
	defer rows.Close()
	m.Items = []MenuItem{}
	for rows.Next() {
		var it MenuItem
		if err := rows.Scan(&it.Ref, &it.Name, &it.SKU, &it.CategoryRef, &it.Category, &it.Price, &it.TaxRateBps, &it.InStock); err != nil {
			return m, err
		}
		m.Items = append(m.Items, it)
	}
	return m, rows.Err()
}

// menuSent records what a successful menu push told the provider, so later syncs send only changes.
func (s *Service) menuSent(ctx context.Context, connID string, m Menu) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM channel_item_state WHERE connection_id = $1`, connID); err != nil {
			return err
		}
		for _, it := range m.Items {
			if _, err := tx.Exec(ctx, `INSERT INTO channel_item_state (connection_id, product_id, in_stock) VALUES ($1, $2, $3)`,
				connID, it.Ref, it.InStock); err != nil {
				return err
			}
		}
		return nil
	})
}

// ReconcileStore sends availability changes (sold out / back in stock) for a store's connections.
func (s *Service) ReconcileStore(ctx context.Context, storeID string) error {
	rows, err := s.pool.Query(ctx, `SELECT id FROM channel_connections WHERE store_id = $1 AND enabled`, storeID)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := s.reconcile(ctx, id); err != nil {
			return err
		}
	}
	return nil
}

// ReconcileAll runs ReconcileStore for every enabled connection (Worker, periodically: stock also changes
// through till sales and adjustments).
func (s *Service) ReconcileAll(ctx context.Context) error {
	rows, err := s.pool.Query(ctx, `SELECT id FROM channel_connections WHERE enabled`)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := s.reconcile(ctx, id); err != nil {
			return err
		}
	}
	return nil
}

// reconcile compares each item's availability with what the provider was last told (items the provider has
// from a menu push) and queues one stock call with the differences.
func (s *Service) reconcile(ctx context.Context, connID string) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Lock the connection so two API instances don't send the same change twice.
		var storeID string
		if err := tx.QueryRow(ctx, `SELECT store_id FROM channel_connections WHERE id = $1 AND enabled FOR UPDATE SKIP LOCKED`,
			connID).Scan(&storeID); err == pgx.ErrNoRows {
			return nil
		} else if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT st.product_id, `+inStockExpr+` FROM channel_item_state st
			JOIN products p ON p.id = st.product_id
			JOIN channel_items ci ON ci.store_id = $2 AND ci.product_id = st.product_id
			LEFT JOIN inventory i ON i.store_id = $2 AND i.product_id = st.product_id
			WHERE st.connection_id = $1 AND st.in_stock <> `+inStockExpr, connID, storeID)
		if err != nil {
			return err
		}
		inStock, outOfStock := []string{}, []string{}
		for rows.Next() {
			var id string
			var want bool
			if err := rows.Scan(&id, &want); err != nil {
				rows.Close()
				return err
			}
			if want {
				inStock = append(inStock, id)
			} else {
				outOfStock = append(outOfStock, id)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if len(inStock)+len(outOfStock) == 0 {
			return nil
		}
		for _, set := range []struct {
			ids []string
			v   bool
		}{{inStock, true}, {outOfStock, false}} {
			if len(set.ids) > 0 {
				if _, err := tx.Exec(ctx, `UPDATE channel_item_state SET in_stock = $3, updated_at = now()
					WHERE connection_id = $1 AND product_id = ANY($2::uuid[])`, connID, set.ids, set.v); err != nil {
					return err
				}
			}
		}
		return s.enqueue(ctx, tx, connID, "stock", stockPayload{InStock: inStock, OutOfStock: outOfStock})
	})
}

type stockPayload struct {
	InStock    []string `json:"inStock"`
	OutOfStock []string `json:"outOfStock"`
}
