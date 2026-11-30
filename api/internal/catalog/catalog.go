// Package catalog manages a business's categories and products, and serves the store catalog to tills.
//
// Plan limit: the free plan allows 100 ACTIVE products at a time. Creating an active product or activating one
// locks the business row and counts, so concurrent requests can't go over. Deactivated and archived (deleted)
// products don't count.
package catalog

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
)

type Service struct {
	pool *pgxpool.Pool
	biz  *business.Service
}

func NewService(pool *pgxpool.Pool, biz *business.Service) *Service {
	return &Service{pool: pool, biz: biz}
}

type Category struct {
	ID         string `json:"id"`
	BusinessID string `json:"businessId"`
	Name       string `json:"name"`
}

type Product struct {
	ID         string    `json:"id"`
	BusinessID string    `json:"businessId"`
	Name       string    `json:"name"`
	SKU        string    `json:"sku"`
	Barcode    string    `json:"barcode"`
	CategoryID *string   `json:"categoryId"`
	Unit       string    `json:"unit"`
	Price      int64     `json:"price"`
	Cost       int64     `json:"cost"`
	TaxRateBps int       `json:"taxRateBps"`
	Active     bool      `json:"active"`
	CreatedAt  time.Time `json:"createdAt"`
	UpdatedAt  time.Time `json:"updatedAt"`
}

const productCols = `p.id, p.business_id, p.name, p.sku, p.barcode, p.category_id, p.unit, p.price, p.cost, p.tax_rate_bps,
	p.active, p.created_at, p.updated_at`

func scanProduct(row pgx.Row, extra ...any) (Product, error) {
	var p Product
	err := row.Scan(append([]any{&p.ID, &p.BusinessID, &p.Name, &p.SKU, &p.Barcode, &p.CategoryID, &p.Unit, &p.Price,
		&p.Cost, &p.TaxRateBps, &p.Active, &p.CreatedAt, &p.UpdatedAt}, extra...)...)
	return p, err
}

// Categories ----------------------------------------------------------------------------------------

func (s *Service) Categories(ctx context.Context, userID, businessID string) ([]Category, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, business_id, name FROM categories WHERE business_id = $1 ORDER BY lower(name)`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Category{}
	for rows.Next() {
		var c Category
		if err := rows.Scan(&c.ID, &c.BusinessID, &c.Name); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Service) SaveCategory(ctx context.Context, userID, businessID, id, name string) (Category, error) {
	if err := s.biz.RequireBusiness(ctx, userID, authz.CanManageCatalog, businessID); err != nil {
		return Category{}, err
	}
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > 80 {
		return Category{}, apperr.Invalidf("name", "1–80 characters")
	}
	c := Category{BusinessID: businessID, Name: name}
	var err error
	if id == "" {
		err = s.pool.QueryRow(ctx, `INSERT INTO categories (business_id, name) VALUES ($1, $2) RETURNING id`, businessID, name).Scan(&c.ID)
	} else {
		if !apperr.IsUUID(id) {
			return Category{}, apperr.ErrNotFound
		}
		c.ID = id
		var tag interface{ RowsAffected() int64 }
		tag, err = s.pool.Exec(ctx, `UPDATE categories SET name = $3 WHERE id = $1 AND business_id = $2`, id, businessID, name)
		if err == nil && tag.RowsAffected() == 0 {
			return Category{}, apperr.ErrNotFound
		}
	}
	if _, ok := apperr.UniqueViolation(err); ok {
		return Category{}, &apperr.Conflict{Field: "name", Message: "a category with this name exists"}
	}
	return c, err
}

// DeleteCategory removes a category; its products keep going without one.
func (s *Service) DeleteCategory(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, authz.CanManageCatalog, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM categories WHERE id = $1 AND business_id = $2`, id, businessID)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	return err
}

// Products ------------------------------------------------------------------------------------------

type ProductInput struct {
	Name       string  `json:"name"`
	SKU        string  `json:"sku"`
	Barcode    string  `json:"barcode"`
	CategoryID *string `json:"categoryId"`
	Unit       string  `json:"unit"`
	Price      int64   `json:"price"`
	Cost       int64   `json:"cost"`
	TaxRateBps int     `json:"taxRateBps"`
	Active     *bool   `json:"active"`
}

var codeRe = regexp.MustCompile(`^[0-9A-Za-z._/-]{1,64}$`)

var Units = []string{"each", "kg", "g", "l", "ml"}

func (in *ProductInput) clean() error {
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 200 {
		return apperr.Invalidf("name", "1–200 characters")
	}
	in.SKU = strings.TrimSpace(in.SKU)
	if in.SKU != "" && !codeRe.MatchString(in.SKU) {
		return apperr.Invalidf("sku", "up to 64 letters, digits or . _ / -")
	}
	in.Barcode = strings.TrimSpace(in.Barcode)
	if in.Barcode != "" && !codeRe.MatchString(in.Barcode) {
		return apperr.Invalidf("barcode", "up to 64 letters, digits or . _ / -")
	}
	if in.CategoryID != nil && (*in.CategoryID == "") {
		in.CategoryID = nil
	}
	if in.CategoryID != nil && !apperr.IsUUID(*in.CategoryID) {
		return apperr.Invalidf("categoryId", "unknown category")
	}
	if in.Unit == "" {
		in.Unit = "each"
	}
	known := false
	for _, u := range Units {
		known = known || u == in.Unit
	}
	if !known {
		return apperr.Invalidf("unit", "each, kg, g, l or ml")
	}
	if in.Price < 0 || in.Price > 1_000_000_000_00 {
		return apperr.Invalidf("price", "0 or more")
	}
	if in.Cost < 0 || in.Cost > 1_000_000_000_00 {
		return apperr.Invalidf("cost", "0 or more")
	}
	if in.TaxRateBps < 0 || in.TaxRateBps > 10000 {
		return apperr.Invalidf("taxRateBps", "0–10000 basis points")
	}
	if in.Active == nil {
		t := true
		in.Active = &t
	}
	return nil
}

func productConflict(err error) error {
	if name, ok := apperr.UniqueViolation(err); ok {
		switch name {
		case "products_barcode_key":
			return &apperr.Conflict{Field: "barcode", Message: "another product has this barcode"}
		case "products_sku_key":
			return &apperr.Conflict{Field: "sku", Message: "another product has this SKU"}
		}
	}
	var fk interface{ SQLState() string }
	if errors.As(err, &fk) && fk.SQLState() == "23503" {
		return apperr.Invalidf("categoryId", "unknown category")
	}
	return err
}

// checkActiveLimit must run in a transaction; it locks the business row. exclude is the product being
// activated (already counted if it was active).
func checkActiveLimit(ctx context.Context, tx pgx.Tx, biz *business.Service, businessID, exclude string) error {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE`, businessID); err != nil {
		return err
	}
	st, err := biz.Settings(ctx, tx, businessID)
	if err != nil {
		return err
	}
	max := st.Plan.MaxActiveProducts
	if max == nil {
		return nil
	}
	var n int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM products WHERE business_id = $1 AND active AND id::text <> $2`,
		businessID, exclude).Scan(&n); err != nil {
		return err
	}
	if n >= *max {
		return &apperr.PlanLimit{Limit: "active_products", Max: *max}
	}
	return nil
}

func (s *Service) CreateProduct(ctx context.Context, userID, businessID string, in ProductInput) (Product, error) {
	if err := s.biz.RequireBusiness(ctx, userID, authz.CanManageCatalog, businessID); err != nil {
		return Product{}, err
	}
	if err := in.clean(); err != nil {
		return Product{}, err
	}
	var p Product
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if *in.Active {
			if err := checkActiveLimit(ctx, tx, s.biz, businessID, ""); err != nil {
				return err
			}
		}
		var err error
		p, err = scanProduct(tx.QueryRow(ctx, `INSERT INTO products AS p (business_id, name, sku, barcode, category_id, unit, price, cost, tax_rate_bps, active)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING `+productCols,
			businessID, in.Name, in.SKU, in.Barcode, in.CategoryID, in.Unit, in.Price, in.Cost, in.TaxRateBps, *in.Active))
		return err
	})
	return p, productConflict(err)
}

func (s *Service) UpdateProduct(ctx context.Context, userID, businessID, id string, in ProductInput) (Product, error) {
	if err := s.biz.RequireBusiness(ctx, userID, authz.CanManageCatalog, businessID); err != nil {
		return Product{}, err
	}
	if !apperr.IsUUID(id) {
		return Product{}, apperr.ErrNotFound
	}
	if err := in.clean(); err != nil {
		return Product{}, err
	}
	var p Product
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var wasActive bool
		err := tx.QueryRow(ctx, `SELECT active FROM products WHERE id = $1 AND business_id = $2 AND NOT archived FOR UPDATE`,
			id, businessID).Scan(&wasActive)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		if *in.Active && !wasActive {
			if err := checkActiveLimit(ctx, tx, s.biz, businessID, id); err != nil {
				return err
			}
		}
		p, err = scanProduct(tx.QueryRow(ctx, `UPDATE products AS p SET name = $3, sku = $4, barcode = $5, category_id = $6, unit = $7,
			price = $8, cost = $9, tax_rate_bps = $10, active = $11, updated_at = now()
			WHERE id = $1 AND business_id = $2 RETURNING `+productCols,
			id, businessID, in.Name, in.SKU, in.Barcode, in.CategoryID, in.Unit, in.Price, in.Cost, in.TaxRateBps, *in.Active))
		return err
	})
	return p, productConflict(err)
}

// ArchiveProduct "deletes" a product: it stays for past sales but is inactive and hidden for good.
func (s *Service) ArchiveProduct(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, authz.CanManageCatalog, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `UPDATE products SET archived = true, active = false, updated_at = now()
		WHERE id = $1 AND business_id = $2 AND NOT archived`, id, businessID)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	return err
}

func (s *Service) GetProduct(ctx context.Context, userID, businessID, id string) (Product, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return Product{}, err
	}
	if !apperr.IsUUID(id) {
		return Product{}, apperr.ErrNotFound
	}
	p, err := scanProduct(s.pool.QueryRow(ctx, `SELECT `+productCols+` FROM products p WHERE p.id = $1 AND p.business_id = $2 AND NOT p.archived`, id, businessID))
	if errors.Is(err, pgx.ErrNoRows) {
		return p, apperr.ErrNotFound
	}
	return p, err
}

type ListQuery struct {
	Q          string
	Barcode    string
	Active     *bool
	CategoryID string
	Limit      int
	Offset     int
}

// search builds the WHERE clause shared by product lists; args start after the fixed ones.
func search(q ListQuery, args []any) (string, []any) {
	where := ""
	if q.Q != "" {
		args = append(args, "%"+strings.ToLower(strings.TrimSpace(q.Q))+"%")
		n := len(args)
		where += ` AND (lower(p.name) LIKE $` + itoa(n) + ` OR lower(p.sku) LIKE $` + itoa(n) + ` OR p.barcode LIKE $` + itoa(n) + `)`
	}
	if q.Barcode != "" {
		args = append(args, strings.TrimSpace(q.Barcode))
		where += ` AND p.barcode = $` + itoa(len(args))
	}
	if q.Active != nil {
		args = append(args, *q.Active)
		where += ` AND p.active = $` + itoa(len(args))
	}
	if q.CategoryID != "" && apperr.IsUUID(q.CategoryID) {
		args = append(args, q.CategoryID)
		where += ` AND p.category_id = $` + itoa(len(args))
	}
	return where, args
}

func itoa(n int) string { return strconv.Itoa(n) }

func (s *Service) ListProducts(ctx context.Context, userID, businessID string, q ListQuery) ([]Product, int, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, 0, err
	}
	where, args := search(q, []any{businessID})
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM products p WHERE p.business_id = $1 AND NOT p.archived`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, `SELECT `+productCols+` FROM products p WHERE p.business_id = $1 AND NOT p.archived`+where+
		` ORDER BY lower(p.name), p.id LIMIT $`+itoa(len(args)-1)+` OFFSET $`+itoa(len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []Product{}
	for rows.Next() {
		p, err := scanProduct(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, p)
	}
	return out, total, rows.Err()
}

// CatalogItem is a product as a till sees it.
type CatalogItem struct {
	Product
	StorePrice int64   `json:"storePrice"`
	Stock      float64 `json:"stock"`
}

// StoreCatalog lists active products with the store's price and stock. With updatedSince it lists every product
// changed since then, inactive ones included (active=false tells an offline till to drop it).
func (s *Service) StoreCatalog(ctx context.Context, userID, storeID string, q ListQuery, updatedSince *time.Time) ([]CatalogItem, int, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanSell, storeID); err != nil {
		return nil, 0, err
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return nil, 0, err
	}
	args := []any{businessID, storeID}
	filter := ` AND p.active AND NOT p.archived`
	if updatedSince != nil {
		args = append(args, *updatedSince)
		filter = ` AND (p.updated_at > $3 OR i.updated_at > $3)`
	}
	where, args := search(q, args)
	from := ` FROM products p LEFT JOIN inventory i ON i.store_id = $2 AND i.product_id = p.id WHERE p.business_id = $1` + filter + where
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*)`+from, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, `SELECT `+productCols+`, COALESCE(i.price_override, p.price), COALESCE(i.quantity_milli, 0)`+from+
		` ORDER BY lower(p.name), p.id LIMIT $`+itoa(len(args)-1)+` OFFSET $`+itoa(len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []CatalogItem{}
	for rows.Next() {
		var it CatalogItem
		var milli int64
		if it.Product, err = scanProduct(rows, &it.StorePrice, &milli); err != nil {
			return nil, 0, err
		}
		it.Stock = float64(milli) / 1000
		out = append(out, it)
	}
	return out, total, rows.Err()
}
