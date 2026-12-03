package catalog

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
)

// Chain controls: head office (can_manage_chain) decides what store managers may change on their own, and keeps
// price zones. Products, prices and price lists are business-wide already.

// ChainPolicy is what stores may change themselves. Head office is never bound by it.
type ChainPolicy struct {
	// Store managers may set a store price for a product.
	StorePrices bool `json:"storePrices"`
	// Store managers may run promotions for their own store (head office's promotions apply everywhere regardless).
	StorePromotions bool `json:"storePromotions"`
}

// LoadChainPolicy reads a business's chain rules (stores may set prices, may not run promotions, until saved).
func LoadChainPolicy(ctx context.Context, q module.Querier, businessID string) (ChainPolicy, error) {
	p := ChainPolicy{StorePrices: true}
	err := q.QueryRow(ctx, `SELECT store_prices, store_promotions FROM retail_settings WHERE business_id = $1`, businessID).
		Scan(&p.StorePrices, &p.StorePromotions)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, nil
	}
	return p, err
}

// HeadOffice reports whether the caller manages the chain of a business (and so is not bound by its rules).
func (s *Service) HeadOffice(ctx context.Context, userID, businessID string) bool {
	return s.biz.RequireBusiness(ctx, userID, perm.CanManageChain, businessID) == nil
}

func (s *Service) ChainPolicy(ctx context.Context, userID, businessID string) (ChainPolicy, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return ChainPolicy{}, err
	}
	return LoadChainPolicy(ctx, s.pool, businessID)
}

// SaveChainPolicy changes the chain rules (head office).
func (s *Service) SaveChainPolicy(ctx context.Context, userID, businessID string, in ChainPolicy) (ChainPolicy, error) {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageChain, businessID); err != nil {
		return ChainPolicy{}, err
	}
	if _, err := s.pool.Exec(ctx, `INSERT INTO retail_settings (business_id, store_prices, store_promotions) VALUES ($1, $2, $3)
		ON CONFLICT (business_id) DO UPDATE SET store_prices = $2, store_promotions = $3, updated_at = now()`,
		businessID, in.StorePrices, in.StorePromotions); err != nil {
		return ChainPolicy{}, err
	}
	return LoadChainPolicy(ctx, s.pool, businessID)
}

// StoreChain is the chain rules as they apply to the caller at one store, for the store's screens.
type StoreChain struct {
	ChainPolicy
	HeadOffice bool `json:"headOffice"`
	// The caller may not set store prices / run store promotions here.
	PricesLocked     bool    `json:"pricesLocked"`
	PromotionsLocked bool    `json:"promotionsLocked"`
	ZoneID           *string `json:"zoneId"`
	ZoneName         string  `json:"zoneName"`
}

// StoreChain returns the chain rules for the caller at a store (anyone working there).
func (s *Service) StoreChain(ctx context.Context, userID, storeID string) (StoreChain, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return StoreChain{}, err
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return StoreChain{}, err
	}
	p, err := LoadChainPolicy(ctx, s.pool, bid)
	if err != nil {
		return StoreChain{}, err
	}
	out := StoreChain{ChainPolicy: p, HeadOffice: s.HeadOffice(ctx, userID, bid)}
	out.PricesLocked = !out.HeadOffice && !p.StorePrices
	out.PromotionsLocked = !out.HeadOffice && !p.StorePromotions
	err = s.pool.QueryRow(ctx, `SELECT z.id::text, z.name FROM retail_store_zones sz JOIN retail_price_zones z ON z.id = sz.zone_id
		WHERE sz.store_id = $1`, storeID).Scan(&out.ZoneID, &out.ZoneName)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return StoreChain{}, err
	}
	return out, nil
}

// PriceZone is a named price list for a group of stores. Products not listed sell at the product price; a store
// price (when allowed) still comes first, and a customer's price list before that.
type PriceZone struct {
	ID       string      `json:"id"`
	Name     string      `json:"name"`
	StoreIDs []string    `json:"storeIds"`
	Prices   []ZonePrice `json:"prices"`
}

type ZonePrice struct {
	ProductID string `json:"productId"`
	Name      string `json:"name"` // read only
	Price     int64  `json:"price"`
}

func (s *Service) PriceZones(ctx context.Context, userID, businessID string) ([]PriceZone, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	return s.priceZones(ctx, businessID, "")
}

func (s *Service) priceZones(ctx context.Context, businessID, id string) ([]PriceZone, error) {
	rows, err := s.pool.Query(ctx, `SELECT z.id, z.name,
		ARRAY(SELECT sz.store_id::text FROM retail_store_zones sz JOIN stores st ON st.id = sz.store_id
			WHERE sz.zone_id = z.id ORDER BY lower(st.name)),
		COALESCE((SELECT json_agg(json_build_object('productId', zp.product_id, 'name', p.name, 'price', zp.price) ORDER BY lower(p.name))
			FROM retail_zone_prices zp JOIN retail_products p ON p.id = zp.product_id WHERE zp.zone_id = z.id AND NOT p.archived), '[]')
		FROM retail_price_zones z WHERE z.business_id = $1 AND ($2 = '' OR z.id::text = $2) ORDER BY lower(z.name)`, businessID, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (PriceZone, error) {
		var z PriceZone
		err := r.Scan(&z.ID, &z.Name, &z.StoreIDs, &z.Prices)
		return z, err
	})
}

// touchZone marks the zone's products changed, so offline tills (catalog?updatedSince) pick up the new prices.
func touchZone(ctx context.Context, tx pgx.Tx, zoneID string) error {
	_, err := tx.Exec(ctx, `UPDATE retail_products SET updated_at = now()
		WHERE id IN (SELECT product_id FROM retail_zone_prices WHERE zone_id = $1)`, zoneID)
	return err
}

// SavePriceZone creates or replaces a zone: its name, its stores (moved here from any other zone; stores left out
// leave it) and its prices (replaced as a whole). Head office only.
func (s *Service) SavePriceZone(ctx context.Context, userID, businessID, id string, in PriceZone) (PriceZone, error) {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageChain, businessID); err != nil {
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
	products := make([]string, 0, len(in.Prices))
	for i, p := range in.Prices {
		if !apperr.IsUUID(p.ProductID) {
			return PriceZone{}, apperr.Invalidf(fmt.Sprintf("prices[%d].productId", i), "unknown product")
		}
		if p.Price < 0 {
			return PriceZone{}, apperr.Invalidf(fmt.Sprintf("prices[%d].price", i), "0 or more")
		}
		products = append(products, p.ProductID)
	}
	if in.StoreIDs == nil {
		in.StoreIDs = []string{}
	}
	for _, sid := range in.StoreIDs {
		if !apperr.IsUUID(sid) {
			return PriceZone{}, apperr.Invalidf("storeIds", "unknown store")
		}
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(DISTINCT id) FROM retail_products WHERE business_id = $1 AND NOT archived AND id = ANY($2::uuid[])`,
			businessID, products).Scan(&n); err != nil {
			return err
		}
		if n != len(products) {
			return apperr.Invalidf("prices", "unknown product (or listed twice)")
		}
		if err := tx.QueryRow(ctx, `SELECT count(DISTINCT id) FROM stores WHERE business_id = $1 AND id = ANY($2::uuid[])`,
			businessID, in.StoreIDs).Scan(&n); err != nil {
			return err
		}
		if n != len(in.StoreIDs) {
			return apperr.Invalidf("storeIds", "unknown store (or listed twice)")
		}
		if id == "" {
			if err := tx.QueryRow(ctx, `INSERT INTO retail_price_zones (business_id, name) VALUES ($1, $2) RETURNING id`,
				businessID, in.Name).Scan(&id); err != nil {
				return err
			}
		} else {
			tag, err := tx.Exec(ctx, `UPDATE retail_price_zones SET name = $3, updated_at = now() WHERE id = $1 AND business_id = $2`,
				id, businessID, in.Name)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return apperr.ErrNotFound
			}
			if err := touchZone(ctx, tx, id); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `DELETE FROM retail_zone_prices WHERE zone_id = $1`, id); err != nil {
				return err
			}
		}
		for _, p := range in.Prices {
			if _, err := tx.Exec(ctx, `INSERT INTO retail_zone_prices (zone_id, product_id, price) VALUES ($1, $2, $3)`,
				id, p.ProductID, p.Price); err != nil {
				return err
			}
		}
		if err := touchZone(ctx, tx, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM retail_store_zones WHERE zone_id = $1 AND NOT store_id = ANY($2::uuid[])`,
			id, in.StoreIDs); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO retail_store_zones (store_id, zone_id, business_id) SELECT unnest($2::uuid[]), $1, $3
			ON CONFLICT (store_id) DO UPDATE SET zone_id = EXCLUDED.zone_id`, id, in.StoreIDs, businessID)
		return err
	})
	if _, ok := apperr.UniqueViolation(err); ok {
		return PriceZone{}, &apperr.Conflict{Field: "name", Message: "a price zone with this name exists"}
	}
	if err != nil {
		return PriceZone{}, err
	}
	list, err := s.priceZones(ctx, businessID, id)
	if err != nil {
		return PriceZone{}, err
	}
	if len(list) == 0 {
		return PriceZone{}, apperr.ErrNotFound
	}
	return list[0], nil
}

// DeletePriceZone removes a zone; its stores go back to the product price.
func (s *Service) DeletePriceZone(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageChain, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := touchZone(ctx, tx, id); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `DELETE FROM retail_price_zones WHERE id = $1 AND business_id = $2`, id, businessID)
		if err == nil && tag.RowsAffected() == 0 {
			return apperr.ErrNotFound
		}
		return err
	})
}

// Store-run promotions ------------------------------------------------------------------------------

// StorePromotionList lists the promotions that apply at a store: head office's for every store and the store's own.
func (s *Service) StorePromotionList(ctx context.Context, userID, storeID string) ([]Promotion, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanRunStorePromotions, storeID); err != nil {
		return nil, err
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+promoCols+` FROM retail_promotions WHERE business_id = $1
		AND (store_id IS NULL OR store_id = $2) ORDER BY active DESC, lower(name)`, bid, storeID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Promotion, error) { return scanPromotion(r) })
}

// requireStorePromotions: a store manager, when the chain rules let stores run promotions (head office always).
func (s *Service) requireStorePromotions(ctx context.Context, userID, storeID string) (string, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanRunStorePromotions, storeID); err != nil {
		return "", err
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return "", err
	}
	p, err := LoadChainPolicy(ctx, s.pool, bid)
	if err != nil {
		return "", err
	}
	if !p.StorePromotions && !s.HeadOffice(ctx, userID, bid) {
		return "", apperr.ErrForbidden
	}
	return bid, nil
}

// SaveStorePromotion creates or changes one of the store's own promotions.
func (s *Service) SaveStorePromotion(ctx context.Context, userID, storeID, id string, in Promotion) (Promotion, error) {
	bid, err := s.requireStorePromotions(ctx, userID, storeID)
	if err != nil {
		return Promotion{}, err
	}
	in.StoreID = &storeID
	return s.savePromotion(ctx, bid, id, storeID, in)
}

// DeleteStorePromotion deletes one of the store's own promotions.
func (s *Service) DeleteStorePromotion(ctx context.Context, userID, storeID, id string) error {
	bid, err := s.requireStorePromotions(ctx, userID, storeID)
	if err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM retail_promotions WHERE id = $1 AND business_id = $2 AND store_id = $3`, id, bid, storeID)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	return err
}
