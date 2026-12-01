package online

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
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
	_, err = q.Exec(ctx, `INSERT INTO restaurant_channel_jobs (connection_id, kind, payload) VALUES ($1, $2, $3)`, connID, kind, raw)
	return err
}

// enqueueMenu queues a menu push unless one is already waiting (that one will send the latest menu). A sooner
// push brings a waiting one forward (unless it is already running).
func (s *Service) enqueueMenu(ctx context.Context, q execer, connID string, delay time.Duration) error {
	_, err := q.Exec(ctx, `INSERT INTO restaurant_channel_jobs (connection_id, kind, run_after) VALUES ($1, 'menu', now() + $2::interval)
		ON CONFLICT (connection_id) WHERE kind = 'menu' AND done_at IS NULL AND NOT failed
		DO UPDATE SET run_after = LEAST(restaurant_channel_jobs.run_after, EXCLUDED.run_after)
		WHERE restaurant_channel_jobs.attempts = 0`,
		connID, fmt.Sprintf("%d seconds", int(delay.Seconds())))
	return err
}

type orderStatusPayload struct {
	ExternalID string `json:"externalId"`
	Status     string `json:"status"`
	Message    string `json:"message"`
}

// EnqueueOrderStatus queues telling the provider an order's new status, in the caller's transaction (so it is sent
// only if the change commits).
func (s *Service) EnqueueOrderStatus(ctx context.Context, tx pgx.Tx, connID, externalID, status, message string) error {
	return s.enqueue(ctx, tx, connID, "order_status", orderStatusPayload{ExternalID: externalID, Status: status, Message: message})
}

// MenuChanged queues a (debounced) menu push for every enabled connection of the business: dish names, prices or
// categories changed.
func (s *Service) MenuChanged(ctx context.Context, businessID string) {
	rows, err := s.pool.Query(ctx, `SELECT id FROM restaurant_channel_connections WHERE business_id = $1 AND enabled`, businessID)
	if err == nil {
		var ids []string
		if ids, err = pgx.CollectRows(rows, pgx.RowTo[string]); err == nil {
			for _, id := range ids {
				if err = s.enqueueMenu(ctx, s.pool, id, menuDebounce); err != nil {
					break
				}
			}
		}
	}
	if err != nil {
		slog.Warn("online menu push", "business", businessID, "err", err)
	}
}

// StockChanged sends availability changes for an outlet now (a KOT used ingredients, a dish was switched off…).
// Never fails the caller: the worker's periodic sync catches up.
func (s *Service) StockChanged(ctx context.Context, storeID string) {
	if err := s.ReconcileStore(ctx, storeID); err != nil {
		slog.Warn("online stock sync", "store", storeID, "err", err)
	}
}

// OnlineItem is a dish with its online settings at one outlet.
type OnlineItem struct {
	ItemID    string `json:"itemId"`
	Name      string `json:"name"`
	ShortCode string `json:"shortCode"`
	Category  string `json:"category"`
	Price     int64  `json:"price"` // outlet price
	Listed    bool   `json:"listed"`
	// What customers see: listed dishes are orderable when switched on at the outlet and ingredients allow it.
	InStock bool `json:"inStock"`
}

// listed returns the outlet's dishes listed online.
func (s *Service) listed(ctx context.Context, storeID string) (map[string]bool, error) {
	rows, err := s.pool.Query(ctx, `SELECT item_id FROM restaurant_online_items WHERE store_id = $1 AND listed`, storeID)
	if err != nil {
		return nil, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	out := map[string]bool{}
	for _, id := range ids {
		out[id] = true
	}
	return out, err
}

// Items lists the outlet's active dishes with their online settings (listed first).
func (s *Service) Items(ctx context.Context, userID, storeID, q string, listedOnly bool) ([]OnlineItem, error) {
	if err := s.biz.RequireStore(ctx, userID, canRunOutlet, storeID); err != nil {
		return nil, err
	}
	menu, err := s.rest.OnlineMenu(ctx, storeID)
	if err != nil {
		return nil, err
	}
	listed, err := s.listed(ctx, storeID)
	if err != nil {
		return nil, err
	}
	q = strings.ToLower(strings.TrimSpace(q))
	out, rest := []OnlineItem{}, []OnlineItem{}
	for _, m := range menu {
		if q != "" && !strings.Contains(strings.ToLower(m.Name), q) && !strings.Contains(strings.ToLower(m.SKU), q) {
			continue
		}
		it := OnlineItem{ItemID: m.Ref, Name: m.Name, ShortCode: m.SKU, Category: m.Category, Price: m.Price, Listed: listed[m.Ref], InStock: m.InStock}
		switch {
		case it.Listed:
			out = append(out, it)
		case !listedOnly:
			rest = append(rest, it)
		}
	}
	return append(out, rest...), nil
}

// SetListed lists or unlists a dish online at an outlet; the menu goes out after a short delay (several changes
// together).
func (s *Service) SetListed(ctx context.Context, userID, storeID, itemID string, listed bool) (OnlineItem, error) {
	if err := s.biz.RequireStore(ctx, userID, canRunOutlet, storeID); err != nil {
		return OnlineItem{}, err
	}
	if !apperr.IsUUID(itemID) {
		return OnlineItem{}, apperr.ErrNotFound
	}
	itemID = strings.ToLower(itemID)
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `INSERT INTO restaurant_online_items (store_id, item_id, business_id, listed)
			SELECT s.id, i.id, s.business_id, $3 FROM stores s JOIN restaurant_items i ON i.business_id = s.business_id AND NOT i.archived
			WHERE s.id = $1 AND i.id = $2
			ON CONFLICT (store_id, item_id) DO UPDATE SET listed = EXCLUDED.listed, updated_at = now()`, storeID, itemID, listed)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return apperr.ErrNotFound
		}
		rows, err := tx.Query(ctx, `SELECT id FROM restaurant_channel_connections WHERE store_id = $1 AND enabled`, storeID)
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
		return nil
	})
	if err != nil {
		return OnlineItem{}, err
	}
	items, err := s.Items(ctx, userID, storeID, "", false)
	if err != nil {
		return OnlineItem{}, err
	}
	for _, it := range items {
		if it.ItemID == itemID {
			return it, nil
		}
	}
	return OnlineItem{}, apperr.Invalidf("itemId", "only active menu items can be listed")
}

// buildMenu reads an outlet's online menu: listed, active dishes at the outlet price.
func (s *Service) buildMenu(ctx context.Context, c Conn) (Menu, error) {
	var m Menu
	if err := s.pool.QueryRow(ctx, `SELECT currency, prices_include_tax FROM businesses WHERE id = $1`, c.BusinessID).
		Scan(&m.Currency, &m.PricesIncludeTax); err != nil {
		return m, err
	}
	menu, err := s.rest.OnlineMenu(ctx, c.StoreID)
	if err != nil {
		return m, err
	}
	listed, err := s.listed(ctx, c.StoreID)
	if err != nil {
		return m, err
	}
	m.Items = []MenuItem{}
	for _, it := range menu {
		if listed[it.Ref] {
			m.Items = append(m.Items, it)
		}
	}
	return m, nil
}

// menuSent records what a successful menu push told the provider, so later syncs send only changes.
func (s *Service) menuSent(ctx context.Context, connID string, m Menu) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM restaurant_channel_item_state WHERE connection_id = $1`, connID); err != nil {
			return err
		}
		for _, it := range m.Items {
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_channel_item_state (connection_id, item_id, in_stock) VALUES ($1, $2, $3)`,
				connID, it.Ref, it.InStock); err != nil {
				return err
			}
		}
		return nil
	})
}

// ReconcileStore sends availability changes (sold out / back in stock) for an outlet's connections.
func (s *Service) ReconcileStore(ctx context.Context, storeID string) error {
	rows, err := s.pool.Query(ctx, `SELECT id FROM restaurant_channel_connections WHERE store_id = $1 AND enabled`, storeID)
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

// ReconcileAll runs ReconcileStore for every enabled connection (Worker, periodically: stock also changes through
// purchases, counts and waste).
func (s *Service) ReconcileAll(ctx context.Context) error {
	rows, err := s.pool.Query(ctx, `SELECT id FROM restaurant_channel_connections WHERE enabled`)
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

// reconcile compares each dish's availability with what the provider was last told (dishes it has from a menu
// push) and queues one stock call with the differences.
func (s *Service) reconcile(ctx context.Context, connID string) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Lock the connection so two API instances don't send the same change twice.
		var storeID string
		if err := tx.QueryRow(ctx, `SELECT store_id FROM restaurant_channel_connections WHERE id = $1 AND enabled FOR UPDATE SKIP LOCKED`,
			connID).Scan(&storeID); err == pgx.ErrNoRows {
			return nil
		} else if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT item_id, in_stock FROM restaurant_channel_item_state WHERE connection_id = $1`, connID)
		if err != nil {
			return err
		}
		told := map[string]bool{}
		for rows.Next() {
			var id string
			var v bool
			if err := rows.Scan(&id, &v); err != nil {
				rows.Close()
				return err
			}
			told[id] = v
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if len(told) == 0 {
			return nil
		}
		menu, err := s.rest.OnlineMenu(ctx, storeID)
		if err != nil {
			return err
		}
		now := map[string]bool{}
		for _, it := range menu {
			now[it.Ref] = it.InStock
		}
		inStock, outOfStock := []string{}, []string{}
		for id, was := range told {
			want := now[id] // gone from the menu = not orderable
			switch {
			case want && !was:
				inStock = append(inStock, id)
			case !want && was:
				outOfStock = append(outOfStock, id)
			}
		}
		if len(inStock)+len(outOfStock) == 0 {
			return nil
		}
		for _, set := range []struct {
			ids []string
			v   bool
		}{{inStock, true}, {outOfStock, false}} {
			if len(set.ids) > 0 {
				if _, err := tx.Exec(ctx, `UPDATE restaurant_channel_item_state SET in_stock = $3, updated_at = now()
					WHERE connection_id = $1 AND item_id = ANY($2::uuid[])`, connID, set.ids, set.v); err != nil {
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
