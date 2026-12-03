package catalog

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/promo"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Promotions are set up here and applied by the sales service (package promo) when a sale is priced.

type Promotion struct {
	ID          string       `json:"id"`
	Name        string       `json:"name"`
	Kind        string       `json:"kind"`
	Params      promo.Params `json:"params"`
	ProductIDs  []string     `json:"productIds"`
	CategoryIDs []string     `json:"categoryIds"`
	StartsOn    *string      `json:"startsOn"` // YYYY-MM-DD
	EndsOn      *string      `json:"endsOn"`
	Days        []int        `json:"days"`
	StartTime   *string      `json:"startTime"` // HH:MM
	EndTime     *string      `json:"endTime"`
	CouponCode  string       `json:"couponCode"`
	Active      bool         `json:"active"`
	// StoreID limits the promotion to one store (null: every store). Store-run promotions always have it.
	StoreID   *string   `json:"storeId"`
	CreatedAt time.Time `json:"createdAt"`
}

const promoCols = `id, name, kind, params, product_ids::text[], category_ids::text[], to_char(starts_on, 'YYYY-MM-DD'),
	to_char(ends_on, 'YYYY-MM-DD'), days, to_char(start_time, 'HH24:MI'), to_char(end_time, 'HH24:MI'), coupon_code, active, store_id::text, created_at`

func scanPromotion(row pgx.Row) (Promotion, error) {
	var p Promotion
	err := row.Scan(&p.ID, &p.Name, &p.Kind, &p.Params, &p.ProductIDs, &p.CategoryIDs, &p.StartsOn, &p.EndsOn, &p.Days,
		&p.StartTime, &p.EndTime, &p.CouponCode, &p.Active, &p.StoreID, &p.CreatedAt)
	return p, err
}

var clockRe = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)
var couponRe = regexp.MustCompile(`^[0-9A-Za-z_-]{0,30}$`)

func (p *Promotion) clean() error {
	p.Name = strings.TrimSpace(p.Name)
	if p.Name == "" || utf8.RuneCountInString(p.Name) > 80 {
		return apperr.Invalidf("name", "1–80 characters")
	}
	pr := &p.Params
	switch p.Kind {
	case "buy_x_get_y":
		if pr.BuyQty < 1 || pr.GetQty < 1 || pr.BuyQty > 1000 || pr.GetQty > 1000 {
			return apperr.Invalidf("params.buyQty", "whole numbers: buy 1 or more, get 1 or more")
		}
		if pr.GetPercentBps == 0 {
			pr.GetPercentBps = 10000
		}
		if pr.GetPercentBps < 1 || pr.GetPercentBps > 10000 {
			return apperr.Invalidf("params.getPercentBps", "1–10000 (10000 = free)")
		}
	case "slab":
		if len(pr.Slabs) == 0 || len(pr.Slabs) > 10 {
			return apperr.Invalidf("params.slabs", "1–10 slabs")
		}
		for i, s := range pr.Slabs {
			if m, ok := qty.ToMilli(s.MinQty); !ok || m <= 0 {
				return apperr.Invalidf(fmt.Sprintf("params.slabs[%d].minQty", i), "more than 0")
			}
			if (s.PercentBps > 0) == (s.Amount > 0) || s.PercentBps > 10000 || s.Amount < 0 {
				return apperr.Invalidf(fmt.Sprintf("params.slabs[%d]", i), "a percent or an amount off each unit")
			}
		}
	case "discount":
		if (pr.PercentBps > 0) == (pr.Amount > 0) || pr.PercentBps > 10000 || pr.Amount < 0 {
			return apperr.Invalidf("params", "a percent or an amount off each unit")
		}
	case "bundle":
		if len(pr.Items) < 1 || len(pr.Items) > 10 {
			return apperr.Invalidf("params.items", "1–10 products")
		}
		for i, it := range pr.Items {
			if !apperr.IsUUID(it.ProductID) {
				return apperr.Invalidf(fmt.Sprintf("params.items[%d].productId", i), "unknown product")
			}
			if m, ok := qty.ToMilli(it.Qty); !ok || m <= 0 {
				return apperr.Invalidf(fmt.Sprintf("params.items[%d].qty", i), "more than 0")
			}
		}
		if pr.Price < 0 {
			return apperr.Invalidf("params.price", "0 or more")
		}
	default:
		return apperr.Invalidf("kind", "buy_x_get_y, slab, discount or bundle")
	}
	if p.ProductIDs == nil {
		p.ProductIDs = []string{}
	}
	if p.CategoryIDs == nil {
		p.CategoryIDs = []string{}
	}
	for _, id := range append(append([]string{}, p.ProductIDs...), p.CategoryIDs...) {
		if !apperr.IsUUID(id) {
			return apperr.Invalidf("productIds", "unknown product or category")
		}
	}
	for _, d := range []*string{p.StartsOn, p.EndsOn} {
		if d != nil && *d != "" {
			if _, err := time.Parse("2006-01-02", *d); err != nil {
				return apperr.Invalidf("startsOn", "YYYY-MM-DD")
			}
		}
	}
	p.StartsOn, p.EndsOn = emptyNil(p.StartsOn), emptyNil(p.EndsOn)
	if p.StartsOn != nil && p.EndsOn != nil && *p.EndsOn < *p.StartsOn {
		return apperr.Invalidf("endsOn", "on or after the start")
	}
	if p.Days == nil {
		p.Days = []int{}
	}
	for _, d := range p.Days {
		if d < 0 || d > 6 {
			return apperr.Invalidf("days", "0 (Sunday) to 6 (Saturday)")
		}
	}
	p.StartTime, p.EndTime = emptyNil(p.StartTime), emptyNil(p.EndTime)
	for _, t := range []*string{p.StartTime, p.EndTime} {
		if t != nil && !clockRe.MatchString(*t) {
			return apperr.Invalidf("startTime", "HH:MM")
		}
	}
	p.CouponCode = strings.ToUpper(strings.TrimSpace(p.CouponCode))
	if !couponRe.MatchString(p.CouponCode) {
		return apperr.Invalidf("couponCode", "up to 30 letters, digits, - or _")
	}
	return nil
}

func (s *Service) Promotions(ctx context.Context, userID, businessID string) ([]Promotion, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+promoCols+` FROM retail_promotions WHERE business_id = $1 ORDER BY active DESC, lower(name)`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Promotion{}
	for rows.Next() {
		p, err := scanPromotion(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Service) SavePromotion(ctx context.Context, userID, businessID, id string, in Promotion) (Promotion, error) {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
		return Promotion{}, err
	}
	in.StoreID = emptyNil(in.StoreID)
	if in.StoreID != nil {
		if !apperr.IsUUID(*in.StoreID) {
			return Promotion{}, apperr.Invalidf("storeId", "unknown store")
		}
		if bid, err := s.biz.StoreBusiness(ctx, *in.StoreID); err != nil || bid != businessID {
			return Promotion{}, apperr.Invalidf("storeId", "unknown store")
		}
	}
	return s.savePromotion(ctx, businessID, id, "", in)
}

// savePromotion inserts or updates a promotion; onlyStore ("" = any) limits updates to that store's own promotions.
func (s *Service) savePromotion(ctx context.Context, businessID, id, onlyStore string, in Promotion) (Promotion, error) {
	if err := in.clean(); err != nil {
		return Promotion{}, err
	}
	args := []any{businessID, in.Name, in.Kind, in.Params, in.ProductIDs, in.CategoryIDs, in.StartsOn, in.EndsOn, in.Days,
		in.StartTime, in.EndTime, in.CouponCode, in.Active, in.StoreID}
	var p Promotion
	var err error
	if id == "" {
		p, err = scanPromotion(s.pool.QueryRow(ctx, `INSERT INTO retail_promotions (business_id, name, kind, params, product_ids, category_ids,
			starts_on, ends_on, days, start_time, end_time, coupon_code, active, store_id)
			VALUES ($1, $2, $3, $4, $5::uuid[], $6::uuid[], $7::date, $8::date, $9, $10::time, $11::time, $12, $13, $14::uuid) RETURNING `+promoCols, args...))
	} else {
		if !apperr.IsUUID(id) {
			return Promotion{}, apperr.ErrNotFound
		}
		p, err = scanPromotion(s.pool.QueryRow(ctx, `UPDATE retail_promotions SET name = $2, kind = $3, params = $4, product_ids = $5::uuid[],
			category_ids = $6::uuid[], starts_on = $7::date, ends_on = $8::date, days = $9, start_time = $10::time, end_time = $11::time,
			coupon_code = $12, active = $13, store_id = $14::uuid, updated_at = now()
			WHERE business_id = $1 AND id = $15 AND ($16 = '' OR store_id::text = $16) RETURNING `+promoCols, append(args, id, onlyStore)...))
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return p, apperr.ErrNotFound
	}
	return p, err
}

func (s *Service) DeletePromotion(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM retail_promotions WHERE id = $1 AND business_id = $2`, id, businessID)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	return err
}

// ActivePromotions loads the promotions that are on at a store (every-store ones and its own), for pricing a sale.
func ActivePromotions(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, businessID, storeID string) ([]promo.Promotion, error) {
	rows, err := q.Query(ctx, `SELECT id, name, kind, params, product_ids::text[], category_ids::text[], starts_on, ends_on, days,
		COALESCE(to_char(start_time, 'HH24:MI:SS'), ''), COALESCE(to_char(end_time, 'HH24:MI:SS'), ''), coupon_code
		FROM retail_promotions WHERE business_id = $1 AND active AND (store_id IS NULL OR store_id::text = $2)`, businessID, storeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []promo.Promotion
	for rows.Next() {
		var p promo.Promotion
		if err := rows.Scan(&p.ID, &p.Name, &p.Kind, &p.Params, &p.ProductIDs, &p.CategoryIDs, &p.StartsOn, &p.EndsOn, &p.Days,
			&p.StartTime, &p.EndTime, &p.CouponCode); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// Price lists -----------------------------------------------------------------------------------------

type PriceList struct {
	ID    string          `json:"id"`
	Name  string          `json:"name"`
	Items []PriceListItem `json:"items"`
}

type PriceListItem struct {
	ProductID string `json:"productId"`
	Name      string `json:"name"`
	Price     int64  `json:"price"`
}

func (s *Service) PriceLists(ctx context.Context, userID, businessID string) ([]PriceList, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT l.id, l.name, COALESCE(json_agg(json_build_object('productId', i.product_id, 'name', p.name,
		'price', i.price) ORDER BY lower(p.name)) FILTER (WHERE i.product_id IS NOT NULL), '[]')
		FROM retail_price_lists l LEFT JOIN retail_price_list_items i ON i.price_list_id = l.id
		LEFT JOIN retail_products p ON p.id = i.product_id
		WHERE l.business_id = $1 GROUP BY l.id ORDER BY lower(l.name)`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PriceList{}
	for rows.Next() {
		var l PriceList
		if err := rows.Scan(&l.ID, &l.Name, &l.Items); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

type PriceListInput struct {
	Name  string `json:"name"`
	Items []struct {
		ProductID string `json:"productId"`
		Price     int64  `json:"price"`
	} `json:"items"`
}

// SavePriceList creates or replaces a price list (its items are replaced as a whole).
func (s *Service) SavePriceList(ctx context.Context, userID, businessID, id string, in PriceListInput) (PriceList, error) {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
		return PriceList{}, err
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 80 {
		return PriceList{}, apperr.Invalidf("name", "1–80 characters")
	}
	if len(in.Items) > 5000 {
		return PriceList{}, apperr.Invalidf("items", "at most 5000")
	}
	ids := make([]string, 0, len(in.Items))
	for i, it := range in.Items {
		if !apperr.IsUUID(it.ProductID) {
			return PriceList{}, apperr.Invalidf(fmt.Sprintf("items[%d].productId", i), "unknown product")
		}
		if it.Price < 0 {
			return PriceList{}, apperr.Invalidf(fmt.Sprintf("items[%d].price", i), "0 or more")
		}
		ids = append(ids, it.ProductID)
	}
	if id != "" && !apperr.IsUUID(id) {
		return PriceList{}, apperr.ErrNotFound
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(DISTINCT id) FROM retail_products WHERE business_id = $1 AND id = ANY($2::uuid[])`,
			businessID, ids).Scan(&n); err != nil {
			return err
		}
		if n != len(ids) {
			return apperr.Invalidf("items", "unknown product (or listed twice)")
		}
		if id == "" {
			if err := tx.QueryRow(ctx, `INSERT INTO retail_price_lists (business_id, name) VALUES ($1, $2) RETURNING id`, businessID, in.Name).Scan(&id); err != nil {
				return err
			}
		} else {
			tag, err := tx.Exec(ctx, `UPDATE retail_price_lists SET name = $3 WHERE id = $1 AND business_id = $2`, id, businessID, in.Name)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return apperr.ErrNotFound
			}
			if _, err := tx.Exec(ctx, `DELETE FROM retail_price_list_items WHERE price_list_id = $1`, id); err != nil {
				return err
			}
		}
		for _, it := range in.Items {
			if _, err := tx.Exec(ctx, `INSERT INTO retail_price_list_items (price_list_id, product_id, price) VALUES ($1, $2, $3)`,
				id, it.ProductID, it.Price); err != nil {
				return err
			}
		}
		return nil
	})
	if _, ok := apperr.UniqueViolation(err); ok {
		return PriceList{}, &apperr.Conflict{Field: "name", Message: "a price list with this name exists"}
	}
	if err != nil {
		return PriceList{}, err
	}
	lists, err := s.PriceLists(ctx, userID, businessID)
	for _, l := range lists {
		if l.ID == id {
			return l, err
		}
	}
	return PriceList{}, err
}

func (s *Service) DeletePriceList(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM retail_price_lists WHERE id = $1 AND business_id = $2`, id, businessID)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	return err
}

// CustomerPriceList is the price list a core customer buys at (nil: normal prices).
func (s *Service) CustomerPriceList(ctx context.Context, userID, businessID, customerID string) (*string, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	if !apperr.IsUUID(customerID) {
		return nil, apperr.ErrNotFound
	}
	var id *string
	err := s.pool.QueryRow(ctx, `SELECT price_list_id FROM retail_customer_price_lists WHERE customer_id = $1 AND business_id = $2`,
		customerID, businessID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return id, err
}

// SetCustomerPriceList gives a customer a price list (nil takes it away). Customer accounts are a core permission.
func (s *Service) SetCustomerPriceList(ctx context.Context, userID, businessID, customerID string, listID *string) error {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(customerID) {
		return apperr.ErrNotFound
	}
	if _, err := s.biz.CustomerForSale(ctx, s.pool, businessID, customerID); err != nil {
		return apperr.ErrNotFound
	}
	listID = emptyNil(listID)
	if listID == nil {
		_, err := s.pool.Exec(ctx, `DELETE FROM retail_customer_price_lists WHERE customer_id = $1 AND business_id = $2`, customerID, businessID)
		return err
	}
	if !apperr.IsUUID(*listID) {
		return apperr.Invalidf("priceListId", "unknown price list")
	}
	_, err := s.pool.Exec(ctx, `INSERT INTO retail_customer_price_lists (customer_id, business_id, price_list_id) VALUES ($1, $2, $3)
		ON CONFLICT (customer_id) DO UPDATE SET price_list_id = EXCLUDED.price_list_id`, customerID, businessID, *listID)
	var fk interface{ SQLState() string }
	if errors.As(err, &fk) && fk.SQLState() == "23503" {
		return apperr.Invalidf("priceListId", "unknown price list")
	}
	return err
}
