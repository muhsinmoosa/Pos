package restaurant

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
)

// Chain controls: head office (can_manage_chain) decides what outlet managers may change on their own, and keeps
// price zones. Menu, recipes and online menus are business-wide already, so a menu change reaches every outlet.

// ChainPolicy is what outlets may change themselves. Head office is never bound by it.
type ChainPolicy struct {
	// Outlet managers may set their own dish prices (the price override).
	OutletPrices bool `json:"outletPrices"`
	// Outlet managers may switch dishes on and off (a dish out of stock for the day).
	OutletSwitch bool `json:"outletSwitch"`
}

func (s *Service) chainPolicy(ctx context.Context, q querier, businessID string) (ChainPolicy, error) {
	p := ChainPolicy{OutletPrices: true, OutletSwitch: true}
	err := q.QueryRow(ctx, `SELECT outlet_prices, outlet_switch FROM restaurant_chain_settings WHERE business_id = $1`, businessID).
		Scan(&p.OutletPrices, &p.OutletSwitch)
	if err != nil && !isNoRows(err) {
		return p, err
	}
	return p, nil
}

// headOffice reports whether the caller manages the chain (and so is not bound by its policy).
func (s *Service) headOffice(ctx context.Context, userID, businessID string) bool {
	return s.biz.RequireBusiness(ctx, userID, authz.CanManageChain, businessID) == nil
}

// ChainPolicy returns the business's chain rules (anyone who sees the business).
func (s *Service) ChainPolicy(ctx context.Context, userID, businessID string) (ChainPolicy, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return ChainPolicy{}, err
	}
	return s.chainPolicy(ctx, s.pool, businessID)
}

// SaveChainPolicy changes the chain rules (head office).
func (s *Service) SaveChainPolicy(ctx context.Context, userID, businessID string, in ChainPolicy) (ChainPolicy, error) {
	if err := s.biz.RequireBusiness(ctx, userID, authz.CanManageChain, businessID); err != nil {
		return ChainPolicy{}, err
	}
	if _, err := s.pool.Exec(ctx, `INSERT INTO restaurant_chain_settings (business_id, outlet_prices, outlet_switch) VALUES ($1, $2, $3)
		ON CONFLICT (business_id) DO UPDATE SET outlet_prices = $2, outlet_switch = $3, updated_at = now()`,
		businessID, in.OutletPrices, in.OutletSwitch); err != nil {
		return ChainPolicy{}, err
	}
	return s.chainPolicy(ctx, s.pool, businessID)
}

// PriceZone is a named price list for a group of outlets (city, airport, highway). Dishes not listed sell at the
// menu price; an outlet's own override (when allowed) still comes first. A dish sold by variant (half/full) is
// priced per variant.
type PriceZone struct {
	ID       string      `json:"id"`
	Name     string      `json:"name"`
	StoreIDs []string    `json:"storeIds"`
	Prices   []ZonePrice `json:"prices"`
}

type ZonePrice struct {
	ItemID string `json:"itemId"`
	// VariantID makes this the zone's price of one variant of the dish; empty = the dish's own price.
	VariantID string `json:"variantId,omitempty"`
	Name      string `json:"name"` // read only; "Biryani (Half)" for a variant
	Price     int64  `json:"price"`
}

// PriceZones lists the business's zones with their outlets and prices (anyone who sees the business).
func (s *Service) PriceZones(ctx context.Context, userID, businessID string) ([]PriceZone, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	return s.priceZones(ctx, businessID, "")
}

func (s *Service) priceZones(ctx context.Context, businessID, id string) ([]PriceZone, error) {
	rows, err := s.pool.Query(ctx, `SELECT z.id, z.name,
		ARRAY(SELECT oz.store_id::text FROM restaurant_outlet_zones oz JOIN stores st ON st.id = oz.store_id
			WHERE oz.zone_id = z.id ORDER BY lower(st.name)),
		COALESCE((SELECT json_agg(json_build_object('itemId', p.item_id, 'variantId', p.variant_id, 'name', p.name, 'price', p.price)
				ORDER BY lower(p.item), p.position)
			FROM (SELECT zp.item_id, '' AS variant_id, i.name AS item, i.name, zp.price, -1 AS position
					FROM restaurant_zone_prices zp JOIN restaurant_items i ON i.id = zp.item_id WHERE zp.zone_id = z.id AND NOT i.archived
				UNION ALL
				SELECT v.item_id, v.id::text, i.name, i.name || ' (' || v.name || ')', zv.price, v.position
					FROM restaurant_zone_variant_prices zv JOIN restaurant_item_variants v ON v.id = zv.variant_id
					JOIN restaurant_items i ON i.id = v.item_id WHERE zv.zone_id = z.id AND NOT i.archived) p), '[]')
		FROM restaurant_price_zones z WHERE z.business_id = $1 AND ($2 = '' OR z.id::text = $2) ORDER BY lower(z.name)`, businessID, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (PriceZone, error) {
		var z PriceZone
		err := r.Scan(&z.ID, &z.Name, &z.StoreIDs, &z.Prices)
		return z, err
	})
}

// SavePriceZone creates or replaces a zone: its name, its outlets (moved here from any other zone; outlets left out
// leave it) and its prices (replaced as a whole). Head office only.
func (s *Service) SavePriceZone(ctx context.Context, userID, businessID, id string, in PriceZone) (PriceZone, error) {
	if err := s.biz.RequireBusiness(ctx, userID, authz.CanManageChain, businessID); err != nil {
		return PriceZone{}, err
	}
	if id != "" && !apperr.IsUUID(id) {
		return PriceZone{}, apperr.ErrNotFound
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 80 {
		return PriceZone{}, apperr.Invalidf("name", "1–80 characters")
	}
	if len(in.Prices) > 5000 {
		return PriceZone{}, apperr.Invalidf("prices", "at most 5000")
	}
	items := make([]string, 0, len(in.Prices))
	var variants, variantItems []string
	for i, p := range in.Prices {
		if !apperr.IsUUID(p.ItemID) {
			return PriceZone{}, apperr.Invalidf(fmt.Sprintf("prices[%d].itemId", i), "unknown dish")
		}
		if p.Price < 0 {
			return PriceZone{}, apperr.Invalidf(fmt.Sprintf("prices[%d].price", i), "0 or more")
		}
		switch {
		case p.VariantID == "":
			items = append(items, p.ItemID)
		case !apperr.IsUUID(p.VariantID):
			return PriceZone{}, apperr.Invalidf(fmt.Sprintf("prices[%d].variantId", i), "unknown variant")
		default:
			variants, variantItems = append(variants, p.VariantID), append(variantItems, p.ItemID)
		}
	}
	for _, sid := range in.StoreIDs {
		if !apperr.IsUUID(sid) {
			return PriceZone{}, apperr.Invalidf("storeIds", "unknown outlet")
		}
	}
	if in.StoreIDs == nil {
		in.StoreIDs = []string{}
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(DISTINCT id) FROM restaurant_items WHERE business_id = $1 AND NOT archived AND id = ANY($2::uuid[])`,
			businessID, items).Scan(&n); err != nil {
			return err
		}
		if n != len(items) {
			return apperr.Invalidf("prices", "unknown dish (or listed twice)")
		}
		if err := tx.QueryRow(ctx, `SELECT count(DISTINCT v.id) FROM unnest($2::uuid[], $3::uuid[]) AS p (variant_id, item_id)
			JOIN restaurant_item_variants v ON v.id = p.variant_id AND v.item_id = p.item_id
			JOIN restaurant_items i ON i.id = v.item_id WHERE i.business_id = $1 AND NOT i.archived`,
			businessID, variants, variantItems).Scan(&n); err != nil {
			return err
		}
		if n != len(variants) {
			return apperr.Invalidf("prices", "unknown variant of a dish (or listed twice)")
		}
		if err := tx.QueryRow(ctx, `SELECT count(DISTINCT id) FROM stores WHERE business_id = $1 AND id = ANY($2::uuid[])`,
			businessID, in.StoreIDs).Scan(&n); err != nil {
			return err
		}
		if n != len(in.StoreIDs) {
			return apperr.Invalidf("storeIds", "unknown outlet (or listed twice)")
		}
		if id == "" {
			if err := tx.QueryRow(ctx, `INSERT INTO restaurant_price_zones (business_id, name) VALUES ($1, $2) RETURNING id`,
				businessID, in.Name).Scan(&id); err != nil {
				return err
			}
		} else {
			tag, err := tx.Exec(ctx, `UPDATE restaurant_price_zones SET name = $3, updated_at = now() WHERE id = $1 AND business_id = $2`,
				id, businessID, in.Name)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return apperr.ErrNotFound
			}
			if _, err := tx.Exec(ctx, `DELETE FROM restaurant_zone_prices WHERE zone_id = $1`, id); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `DELETE FROM restaurant_zone_variant_prices WHERE zone_id = $1`, id); err != nil {
				return err
			}
		}
		for _, p := range in.Prices {
			var err error
			if p.VariantID == "" {
				_, err = tx.Exec(ctx, `INSERT INTO restaurant_zone_prices (zone_id, item_id, price) VALUES ($1, $2, $3)`, id, p.ItemID, p.Price)
			} else {
				_, err = tx.Exec(ctx, `INSERT INTO restaurant_zone_variant_prices (zone_id, variant_id, price) VALUES ($1, $2, $3)`,
					id, p.VariantID, p.Price)
			}
			if err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM restaurant_outlet_zones WHERE zone_id = $1 AND NOT store_id = ANY($2::uuid[])`,
			id, in.StoreIDs); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO restaurant_outlet_zones (store_id, zone_id, business_id) SELECT unnest($2::uuid[]), $1, $3
			ON CONFLICT (store_id) DO UPDATE SET zone_id = EXCLUDED.zone_id`, id, in.StoreIDs, businessID)
		return err
	})
	if _, ok := apperr.UniqueViolation(err); ok {
		return PriceZone{}, &apperr.Conflict{Field: "name", Message: "a price zone with this name exists"}
	}
	if err != nil {
		return PriceZone{}, err
	}
	s.menuChanged(ctx, businessID) // online menus carry the outlet price
	list, err := s.priceZones(ctx, businessID, id)
	if err != nil {
		return PriceZone{}, err
	}
	if len(list) == 0 {
		return PriceZone{}, apperr.ErrNotFound
	}
	return list[0], nil
}

// DeletePriceZone removes a zone; its outlets go back to the menu price.
func (s *Service) DeletePriceZone(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, authz.CanManageChain, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM restaurant_price_zones WHERE id = $1 AND business_id = $2`, id, businessID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	s.menuChanged(ctx, businessID)
	return nil
}

// checkOutletChange enforces the chain policy on an outlet manager's change to a dish (head office may do anything).
func (s *Service) checkOutletChange(ctx context.Context, userID, storeID, itemID string, in OutletInput) error {
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return err
	}
	p, err := s.chainPolicy(ctx, s.pool, businessID)
	if err != nil || (p.OutletPrices && p.OutletSwitch) || s.headOffice(ctx, userID, businessID) {
		return err
	}
	enabled, override := true, (*int64)(nil)
	err = s.pool.QueryRow(ctx, `SELECT available, price_override FROM restaurant_item_outlet WHERE store_id = $1 AND item_id = $2`,
		storeID, itemID).Scan(&enabled, &override)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if !p.OutletPrices && !samePrice(override, in.PriceOverride) {
		return apperr.Invalidf("priceOverride", "head office sets prices for every outlet")
	}
	if !p.OutletSwitch && enabled != in.Enabled {
		return apperr.Invalidf("enabled", "head office switches dishes on and off")
	}
	return nil
}

func samePrice(a, b *int64) bool {
	return (a == nil && b == nil) || (a != nil && b != nil && *a == *b)
}

// markLocks tells the caller which outlet menu controls the chain policy locks for them.
func (s *Service) markLocks(ctx context.Context, userID, storeID string, items []Item) error {
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return err
	}
	p, err := s.chainPolicy(ctx, s.pool, businessID)
	if err != nil || (p.OutletPrices && p.OutletSwitch) || s.headOffice(ctx, userID, businessID) {
		return err
	}
	for i := range items {
		items[i].Outlet.PriceLocked, items[i].Outlet.SwitchLocked = !p.OutletPrices, !p.OutletSwitch
	}
	return nil
}
