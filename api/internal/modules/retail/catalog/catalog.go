// Package catalog manages a business's categories and products, and serves the store catalog to tills.
//
// Plan limit: the free plan allows 100 ACTIVE products at a time. Creating an active product or activating one
// locks the business row and counts, so concurrent requests can't go over. Deactivated and archived (deleted)
// products don't count.
package catalog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/settings"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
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
	TaxRateBps int       `json:"taxRateBps"` // legacy single rate, used when no tax rate is chosen
	TaxRateID  *string   `json:"taxRateId"`
	TaxCode    string    `json:"taxCode"` // HSN / SAC or another country's code
	MRP        *int64    `json:"mrp"`     // printed maximum retail price
	AboveMRP   bool      `json:"aboveMrp"`
	PLU        string    `json:"plu"` // item code on weighing-scale labels
	Active     bool      `json:"active"`
	CreatedAt  time.Time `json:"createdAt"`
	UpdatedAt  time.Time `json:"updatedAt"`

	TrackBatches   bool              `json:"trackBatches"`
	ParentID       *string           `json:"parentId"`       // a variant's parent
	VariantOptions []string          `json:"variantOptions"` // a parent's attribute names ("Size", "Colour")
	Attributes     map[string]string `json:"attributes"`     // a variant's values
	HasVariants    bool              `json:"hasVariants"`
	Barcodes       []Barcode         `json:"barcodes"`
}

// Barcode is an extra barcode of a product, possibly a pack of several units with its own price.
type Barcode struct {
	ID       string  `json:"id"`
	Barcode  string  `json:"barcode"`
	Label    string  `json:"label"`    // "Case of 12"
	PackSize float64 `json:"packSize"` // base units per scan
	Price    *int64  `json:"price"`    // the pack's price; null = packSize × unit price
}

// ProductCols selects a product (alias p) for ScanProduct.
const ProductCols = `p.id, p.business_id, p.name, p.sku, p.barcode, p.category_id, p.unit, p.price, p.cost, p.tax_rate_bps,
	p.tax_rate_id, p.tax_code, p.mrp, p.plu, p.track_batches, p.parent_id, p.variant_options, p.attributes,
	jsonb_array_length(p.variant_options) > 0, p.active, p.created_at, p.updated_at`

const productCols = ProductCols

// ScanProduct reads ProductCols (and any extra columns after them).
func ScanProduct(row pgx.Row, extra ...any) (Product, error) {
	var p Product
	err := row.Scan(append([]any{&p.ID, &p.BusinessID, &p.Name, &p.SKU, &p.Barcode, &p.CategoryID, &p.Unit, &p.Price,
		&p.Cost, &p.TaxRateBps, &p.TaxRateID, &p.TaxCode, &p.MRP, &p.PLU, &p.TrackBatches, &p.ParentID, &p.VariantOptions,
		&p.Attributes, &p.HasVariants, &p.Active, &p.CreatedAt, &p.UpdatedAt}, extra...)...)
	p.AboveMRP = p.MRP != nil && p.Price > *p.MRP
	p.Barcodes = []Barcode{}
	return p, err
}

func scanProduct(row pgx.Row, extra ...any) (Product, error) { return ScanProduct(row, extra...) }

// LoadBarcodes fills the extra barcodes of some products.
func LoadBarcodes(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, ps []*Product) error {
	if len(ps) == 0 {
		return nil
	}
	idx := map[string][]*Product{}
	ids := make([]string, 0, len(ps))
	for _, p := range ps {
		idx[p.ID] = append(idx[p.ID], p)
		ids = append(ids, p.ID)
	}
	rows, err := q.Query(ctx, `SELECT product_id, id, barcode, label, pack_milli, price FROM retail_product_barcodes
		WHERE product_id = ANY($1::uuid[]) ORDER BY pack_milli, barcode`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var pid string
		var b Barcode
		var milli int64
		if err := rows.Scan(&pid, &b.ID, &b.Barcode, &b.Label, &milli, &b.Price); err != nil {
			return err
		}
		b.PackSize = qty.FromMilli(milli)
		for _, p := range idx[pid] {
			p.Barcodes = append(p.Barcodes, b)
		}
	}
	return rows.Err()
}

// Categories ----------------------------------------------------------------------------------------

func (s *Service) Categories(ctx context.Context, userID, businessID string) ([]Category, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, business_id, name FROM retail_categories WHERE business_id = $1 ORDER BY lower(name)`, businessID)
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
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
		return Category{}, err
	}
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > 80 {
		return Category{}, apperr.Invalidf("name", "1–80 characters")
	}
	c := Category{BusinessID: businessID, Name: name}
	var err error
	if id == "" {
		err = s.pool.QueryRow(ctx, `INSERT INTO retail_categories (business_id, name) VALUES ($1, $2) RETURNING id`, businessID, name).Scan(&c.ID)
	} else {
		if !apperr.IsUUID(id) {
			return Category{}, apperr.ErrNotFound
		}
		c.ID = id
		var tag interface{ RowsAffected() int64 }
		tag, err = s.pool.Exec(ctx, `UPDATE retail_categories SET name = $3 WHERE id = $1 AND business_id = $2`, id, businessID, name)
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
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM retail_categories WHERE id = $1 AND business_id = $2`, id, businessID)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	return err
}

// Products ------------------------------------------------------------------------------------------

type BarcodeInput struct {
	Barcode  string  `json:"barcode"`
	Label    string  `json:"label"`
	PackSize float64 `json:"packSize"` // default 1
	Price    *int64  `json:"price"`
}

type ProductInput struct {
	Name           string            `json:"name"`
	SKU            string            `json:"sku"`
	Barcode        string            `json:"barcode"`
	CategoryID     *string           `json:"categoryId"`
	Unit           string            `json:"unit"`
	Price          int64             `json:"price"`
	Cost           int64             `json:"cost"`
	TaxRateBps     int               `json:"taxRateBps"`
	TaxRateID      *string           `json:"taxRateId"`
	TaxCode        string            `json:"taxCode"`
	MRP            *int64            `json:"mrp"`
	PLU            string            `json:"plu"`
	TrackBatches   bool              `json:"trackBatches"`
	ParentID       *string           `json:"parentId"`
	VariantOptions []string          `json:"variantOptions"`
	Attributes     map[string]string `json:"attributes"`
	Barcodes       []BarcodeInput    `json:"barcodes"`
	Active         *bool             `json:"active"`

	packs []int64
}

var codeRe = regexp.MustCompile(`^[0-9A-Za-z._/-]{1,64}$`)
var taxCodeRe = regexp.MustCompile(`^[0-9A-Za-z .-]{0,20}$`)

var Units = []string{"each", "kg", "g", "l", "ml"}

func emptyNil(p *string) *string {
	if p != nil && strings.TrimSpace(*p) == "" {
		return nil
	}
	return p
}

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
	in.CategoryID = emptyNil(in.CategoryID)
	if in.CategoryID != nil && !apperr.IsUUID(*in.CategoryID) {
		return apperr.Invalidf("categoryId", "unknown category")
	}
	if in.Unit == "" {
		in.Unit = "each"
	}
	if !slices.Contains(Units, in.Unit) {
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
	in.TaxRateID = emptyNil(in.TaxRateID)
	in.TaxCode = strings.TrimSpace(in.TaxCode)
	if !taxCodeRe.MatchString(in.TaxCode) {
		return apperr.Invalidf("taxCode", "up to 20 letters or digits")
	}
	if in.MRP != nil && (*in.MRP < 0 || *in.MRP > 1_000_000_000_00) {
		return apperr.Invalidf("mrp", "0 or more")
	}
	if in.PLU = strings.TrimSpace(in.PLU); in.PLU != "" {
		if len(in.PLU) > 6 || strings.Trim(in.PLU, "0123456789") != "" {
			return apperr.Invalidf("plu", "up to 6 digits")
		}
		in.PLU = settings.NormalizePLU(in.PLU)
	}
	in.ParentID = emptyNil(in.ParentID)
	if in.ParentID != nil && !apperr.IsUUID(*in.ParentID) {
		return apperr.Invalidf("parentId", "unknown product")
	}
	opts := []string{}
	for _, o := range in.VariantOptions {
		o = strings.TrimSpace(o)
		if o == "" || utf8.RuneCountInString(o) > 30 || slices.Contains(opts, o) {
			return apperr.Invalidf("variantOptions", "distinct names of up to 30 characters")
		}
		opts = append(opts, o)
	}
	if len(opts) > 3 {
		return apperr.Invalidf("variantOptions", "at most 3 (size, colour…)")
	}
	in.VariantOptions = opts
	if len(opts) > 0 && in.ParentID != nil {
		return apperr.Invalidf("variantOptions", "a variant can't have variants")
	}
	attrs := map[string]string{}
	for k, v := range in.Attributes {
		k, v = strings.TrimSpace(k), strings.TrimSpace(v)
		if k == "" || v == "" || utf8.RuneCountInString(v) > 40 {
			return apperr.Invalidf("attributes", "each needs a value of up to 40 characters")
		}
		attrs[k] = v
	}
	in.Attributes = attrs
	if in.ParentID == nil && len(attrs) > 0 {
		return apperr.Invalidf("attributes", "only variants have attributes")
	}
	if len(in.Barcodes) > 20 {
		return apperr.Invalidf("barcodes", "at most 20")
	}
	seen := map[string]bool{in.Barcode: in.Barcode != ""}
	in.packs = make([]int64, len(in.Barcodes))
	for i := range in.Barcodes {
		b := &in.Barcodes[i]
		f := fmt.Sprintf("barcodes[%d]", i)
		b.Barcode, b.Label = strings.TrimSpace(b.Barcode), strings.TrimSpace(b.Label)
		if !codeRe.MatchString(b.Barcode) {
			return apperr.Invalidf(f+".barcode", "up to 64 letters, digits or . _ / -")
		}
		if seen[b.Barcode] {
			return &apperr.Conflict{Field: f + ".barcode", Message: "listed twice"}
		}
		seen[b.Barcode] = true
		if utf8.RuneCountInString(b.Label) > 40 {
			return apperr.Invalidf(f+".label", "up to 40 characters")
		}
		if b.PackSize == 0 {
			b.PackSize = 1
		}
		m, ok := qty.ToMilli(b.PackSize)
		if !ok || m <= 0 {
			return apperr.Invalidf(f+".packSize", "more than 0, up to 3 decimals")
		}
		in.packs[i] = m
		if b.Price != nil && *b.Price < 0 {
			return apperr.Invalidf(f+".price", "0 or more")
		}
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
		case "retail_products_barcode_key", "retail_product_barcodes_key":
			return &apperr.Conflict{Field: "barcode", Message: "another product has this barcode"}
		case "retail_products_sku_key":
			return &apperr.Conflict{Field: "sku", Message: "another product has this SKU"}
		case "retail_products_plu_key":
			return &apperr.Conflict{Field: "plu", Message: "another product has this PLU"}
		}
	}
	var fk interface{ SQLState() string }
	if errors.As(err, &fk) && fk.SQLState() == "23503" {
		return apperr.Invalidf("categoryId", "unknown category")
	}
	return err
}

// LimitActiveProducts is the plan limit on active products ("retail.active_products"; free: 100).
const LimitActiveProducts = "retail.active_products"

// checkActiveLimit runs in the caller's transaction (business.CheckLimit locks the business row). exclude is the
// product being activated.
func checkActiveLimit(ctx context.Context, tx pgx.Tx, biz *business.Service, businessID, exclude string) error {
	return biz.CheckLimit(ctx, tx, businessID, LimitActiveProducts, func() (n int, err error) {
		err = tx.QueryRow(ctx, `SELECT count(*) FROM retail_products WHERE business_id = $1 AND active AND id::text <> $2`,
			businessID, exclude).Scan(&n)
		return n, err
	})
}

// checkRelations validates what a product points at, inside the saving transaction. The business row is locked
// first, so two products can't take the same barcode across the two barcode tables at once.
func (s *Service) checkRelations(ctx context.Context, tx pgx.Tx, businessID, id string, in *ProductInput) error {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE`, businessID); err != nil {
		return err
	}
	if err := s.biz.CheckTaxRate(ctx, tx, businessID, deref(in.TaxRateID)); err != nil {
		return err
	}
	if in.ParentID != nil {
		if *in.ParentID == id {
			return apperr.Invalidf("parentId", "a product can't be its own variant")
		}
		var opts []string
		var parentOf bool
		err := tx.QueryRow(ctx, `SELECT variant_options, parent_id IS NOT NULL FROM retail_products
			WHERE id = $1 AND business_id = $2 AND NOT archived`, *in.ParentID, businessID).Scan(&opts, &parentOf)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && (len(opts) == 0 || parentOf)) {
			return apperr.Invalidf("parentId", "not a product with variants")
		}
		if err != nil {
			return err
		}
		for k := range in.Attributes {
			if !slices.Contains(opts, k) {
				return apperr.Invalidf("attributes", "the parent has no option "+k)
			}
		}
		if len(in.Attributes) == 0 {
			return apperr.Invalidf("attributes", "choose the variant's "+strings.Join(opts, ", "))
		}
	}
	if len(in.VariantOptions) > 0 && id != "" {
		var children bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM retail_products WHERE parent_id = $1 AND NOT archived
			AND EXISTS (SELECT 1 FROM jsonb_object_keys(attributes) k WHERE NOT (k = ANY($2::text[]))))`, id, in.VariantOptions).Scan(&children); err != nil {
			return err
		}
		if children {
			return apperr.Invalidf("variantOptions", "variants use an option you removed")
		}
	}
	if len(in.VariantOptions) == 0 && id != "" {
		var children bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM retail_products WHERE parent_id = $1 AND NOT archived)`, id).Scan(&children); err != nil {
			return err
		}
		if children {
			return apperr.Invalidf("variantOptions", "this product has variants")
		}
	}
	codes := []string{}
	for _, b := range in.Barcodes {
		codes = append(codes, b.Barcode)
	}
	var clash bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM retail_products WHERE business_id = $1 AND NOT archived AND id::text <> $2
		AND barcode <> '' AND barcode = ANY($3::text[]))`, businessID, id, codes).Scan(&clash); err != nil {
		return err
	}
	if !clash && in.Barcode != "" {
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM retail_product_barcodes WHERE business_id = $1 AND product_id::text <> $2
			AND barcode = $3)`, businessID, id, in.Barcode).Scan(&clash); err != nil {
			return err
		}
	}
	if clash {
		return &apperr.Conflict{Field: "barcode", Message: "another product has this barcode"}
	}
	return nil
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func saveBarcodes(ctx context.Context, tx pgx.Tx, businessID, id string, in *ProductInput) error {
	if _, err := tx.Exec(ctx, `DELETE FROM retail_product_barcodes WHERE product_id = $1`, id); err != nil {
		return err
	}
	for i, b := range in.Barcodes {
		if _, err := tx.Exec(ctx, `INSERT INTO retail_product_barcodes (business_id, product_id, barcode, label, pack_milli, price)
			VALUES ($1, $2, $3, $4, $5, $6)`, businessID, id, b.Barcode, b.Label, in.packs[i], b.Price); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) loadProduct(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, businessID, id string) (Product, error) {
	p, err := scanProduct(q.QueryRow(ctx, `SELECT `+productCols+` FROM retail_products p WHERE p.id = $1 AND p.business_id = $2 AND NOT p.archived`, id, businessID))
	if errors.Is(err, pgx.ErrNoRows) {
		return p, apperr.ErrNotFound
	}
	if err != nil {
		return p, err
	}
	return p, LoadBarcodes(ctx, q, []*Product{&p})
}

const productWrite = `name = $3, sku = $4, barcode = $5, category_id = $6, unit = $7, price = $8, cost = $9, tax_rate_bps = $10,
	active = $11, tax_rate_id = $12, tax_code = $13, mrp = $14, plu = $15, track_batches = $16, parent_id = $17,
	variant_options = $18, attributes = $19, updated_at = now()`

func writeArgs(id, businessID string, in *ProductInput) []any {
	opts, _ := json.Marshal(in.VariantOptions)
	attrs, _ := json.Marshal(in.Attributes)
	return []any{id, businessID, in.Name, in.SKU, in.Barcode, in.CategoryID, in.Unit, in.Price, in.Cost, in.TaxRateBps, *in.Active,
		in.TaxRateID, in.TaxCode, in.MRP, in.PLU, in.TrackBatches, in.ParentID, opts, attrs}
}

func (s *Service) CreateProduct(ctx context.Context, userID, businessID string, in ProductInput) (Product, error) {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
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
		if err := s.checkRelations(ctx, tx, businessID, "", &in); err != nil {
			return err
		}
		var id string
		if err := tx.QueryRow(ctx, `INSERT INTO retail_products (business_id, name, price) VALUES ($1, $2, 0) RETURNING id`,
			businessID, in.Name).Scan(&id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE retail_products SET `+productWrite+` WHERE id = $1 AND business_id = $2`, writeArgs(id, businessID, &in)...); err != nil {
			return err
		}
		if err := saveBarcodes(ctx, tx, businessID, id, &in); err != nil {
			return err
		}
		var err error
		p, err = s.loadProduct(ctx, tx, businessID, id)
		return err
	})
	return p, productConflict(err)
}

func (s *Service) UpdateProduct(ctx context.Context, userID, businessID, id string, in ProductInput) (Product, error) {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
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
		err := tx.QueryRow(ctx, `SELECT active FROM retail_products WHERE id = $1 AND business_id = $2 AND NOT archived FOR UPDATE`,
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
		if err := s.checkRelations(ctx, tx, businessID, id, &in); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE retail_products SET `+productWrite+` WHERE id = $1 AND business_id = $2`, writeArgs(id, businessID, &in)...); err != nil {
			return err
		}
		if err := saveBarcodes(ctx, tx, businessID, id, &in); err != nil {
			return err
		}
		p, err = s.loadProduct(ctx, tx, businessID, id)
		return err
	})
	return p, productConflict(err)
}

// ArchiveProduct "deletes" a product: it stays for past sales but is inactive and hidden for good. Its extra
// barcodes are freed for other products.
func (s *Service) ArchiveProduct(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE retail_products SET archived = true, active = false, updated_at = now()
			WHERE id = $1 AND business_id = $2 AND NOT archived`, id, businessID)
		if err == nil && tag.RowsAffected() == 0 {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `DELETE FROM retail_product_barcodes WHERE product_id = $1`, id)
		return err
	})
}

func (s *Service) GetProduct(ctx context.Context, userID, businessID, id string) (Product, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return Product{}, err
	}
	if !apperr.IsUUID(id) {
		return Product{}, apperr.ErrNotFound
	}
	return s.loadProduct(ctx, s.pool, businessID, id)
}

type ListQuery struct {
	Q          string
	Barcode    string
	Active     *bool
	CategoryID string
	ParentID   string
	Limit      int
	Offset     int
}

// search builds the WHERE clause shared by product lists; args start after the fixed ones. Barcodes match the
// product's own and its extra (pack) barcodes.
func search(q ListQuery, args []any) (string, []any) {
	where := ""
	if q.Q != "" {
		args = append(args, "%"+strings.ToLower(strings.TrimSpace(q.Q))+"%")
		n := itoa(len(args))
		where += ` AND (lower(p.name) LIKE $` + n + ` OR lower(p.sku) LIKE $` + n + ` OR p.barcode LIKE $` + n + `
			OR EXISTS (SELECT 1 FROM retail_product_barcodes xb WHERE xb.product_id = p.id AND xb.barcode LIKE $` + n + `))`
	}
	if q.Barcode != "" {
		args = append(args, strings.TrimSpace(q.Barcode))
		n := itoa(len(args))
		where += ` AND (p.barcode = $` + n + ` OR EXISTS (SELECT 1 FROM retail_product_barcodes xb WHERE xb.product_id = p.id AND xb.barcode = $` + n + `))`
	}
	if q.Active != nil {
		args = append(args, *q.Active)
		where += ` AND p.active = $` + itoa(len(args))
	}
	if q.CategoryID != "" && apperr.IsUUID(q.CategoryID) {
		args = append(args, q.CategoryID)
		where += ` AND p.category_id = $` + itoa(len(args))
	}
	if q.ParentID != "" && apperr.IsUUID(q.ParentID) {
		args = append(args, q.ParentID)
		where += ` AND p.parent_id = $` + itoa(len(args))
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
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM retail_products p WHERE p.business_id = $1 AND NOT p.archived`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, `SELECT `+productCols+` FROM retail_products p WHERE p.business_id = $1 AND NOT p.archived`+where+
		` ORDER BY lower(p.name), p.id LIMIT $`+itoa(len(args)-1)+` OFFSET $`+itoa(len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	out := []Product{}
	for rows.Next() {
		p, err := scanProduct(rows)
		if err != nil {
			rows.Close()
			return nil, 0, err
		}
		out = append(out, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	ptrs := make([]*Product, len(out))
	for i := range out {
		ptrs[i] = &out[i]
	}
	return out, total, LoadBarcodes(ctx, s.pool, ptrs)
}

// CatalogItem is a product as a till sees it.
type CatalogItem struct {
	Product
	StorePrice int64   `json:"storePrice"`
	Stock      float64 `json:"stock"`
	// Batch-tracked products: the earliest expiry of stock on hand and how much has expired.
	NextExpiry   *time.Time `json:"nextExpiry"`
	ExpiredStock float64    `json:"expiredStock"`
}

const catalogExtra = `, COALESCE(i.price_override, zp.price, p.price), COALESCE(i.quantity_milli, 0),
	(SELECT min(b.expires_on) FROM retail_batches b WHERE b.store_id = $2 AND b.product_id = p.id AND b.quantity_milli > 0
		AND (b.expires_on IS NULL OR b.expires_on >= (now() AT TIME ZONE st.timezone)::date)),
	(SELECT COALESCE(sum(b.quantity_milli), 0) FROM retail_batches b WHERE b.store_id = $2 AND b.product_id = p.id
		AND b.expires_on < (now() AT TIME ZONE st.timezone)::date)`

const catalogFrom = ` FROM retail_products p JOIN stores st ON st.id = $2 LEFT JOIN retail_inventory i ON i.store_id = $2 AND i.product_id = p.id
	LEFT JOIN retail_store_zones sz ON sz.store_id = $2 LEFT JOIN retail_zone_prices zp ON zp.zone_id = sz.zone_id AND zp.product_id = p.id
	WHERE p.business_id = $1`

func scanCatalogItem(row pgx.Row) (CatalogItem, error) {
	var it CatalogItem
	var milli, expired int64
	var err error
	if it.Product, err = scanProduct(row, &it.StorePrice, &milli, &it.NextExpiry, &expired); err != nil {
		return it, err
	}
	it.Stock, it.ExpiredStock = qty.FromMilli(milli), qty.FromMilli(expired)
	it.AboveMRP = it.MRP != nil && it.StorePrice > *it.MRP
	return it, nil
}

func catalogPtrs(items []CatalogItem) []*Product {
	ptrs := make([]*Product, len(items))
	for i := range items {
		ptrs[i] = &items[i].Product
	}
	return ptrs
}

// StoreCatalog lists active products with the store's price and stock. With updatedSince it lists every product
// changed since then, inactive ones included (active=false tells an offline till to drop it).
func (s *Service) StoreCatalog(ctx context.Context, userID, storeID string, q ListQuery, updatedSince *time.Time) ([]CatalogItem, int, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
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
	from := catalogFrom + filter + where
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*)`+from, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, `SELECT `+productCols+catalogExtra+from+
		` ORDER BY lower(p.name), p.id LIMIT $`+itoa(len(args)-1)+` OFFSET $`+itoa(len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	out := []CatalogItem{}
	for rows.Next() {
		it, err := scanCatalogItem(rows)
		if err != nil {
			rows.Close()
			return nil, 0, err
		}
		out = append(out, it)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	return out, total, LoadBarcodes(ctx, s.pool, catalogPtrs(out))
}

// Resolved is what a scanned code stands for.
type Resolved struct {
	Kind      string          `json:"kind"` // product | pack | scale
	ProductID string          `json:"-"`
	Pack      *Barcode        `json:"pack"`     // kind pack
	Quantity  float64         `json:"quantity"` // base units the scan stands for (packs: the pack size)
	Price     *int64          `json:"price"`    // price labels: the price printed
	Label     *settings.Label `json:"-"`
}

// Resolve finds what a code is: a product's barcode or SKU, an extra (pack) barcode, or a weighing-scale label.
func Resolve(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, businessID string, sc settings.Scale, code string) (Resolved, error) {
	code = strings.TrimSpace(code)
	if code == "" {
		return Resolved{}, apperr.ErrNotFound
	}
	r := Resolved{Kind: "product", Quantity: 1}
	err := q.QueryRow(ctx, `SELECT id FROM retail_products WHERE business_id = $1 AND NOT archived AND (barcode = $2 OR lower(sku) = lower($2))
		ORDER BY barcode = $2 DESC LIMIT 1`, businessID, code).Scan(&r.ProductID)
	if err == nil {
		return r, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return r, err
	}
	var b Barcode
	var milli int64
	err = q.QueryRow(ctx, `SELECT b.product_id, b.id, b.barcode, b.label, b.pack_milli, b.price FROM retail_product_barcodes b
		JOIN retail_products p ON p.id = b.product_id AND NOT p.archived WHERE b.business_id = $1 AND b.barcode = $2`, businessID, code).
		Scan(&r.ProductID, &b.ID, &b.Barcode, &b.Label, &milli, &b.Price)
	if err == nil {
		b.PackSize = qty.FromMilli(milli)
		r.Kind, r.Pack, r.Quantity = "pack", &b, b.PackSize
		return r, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return r, err
	}
	l, ok := sc.Decode(code)
	if !ok {
		return Resolved{}, apperr.ErrNotFound
	}
	err = q.QueryRow(ctx, `SELECT id FROM retail_products WHERE business_id = $1 AND NOT archived AND plu = $2`, businessID, l.PLU).Scan(&r.ProductID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Resolved{}, apperr.ErrNotFound
	}
	r.Kind, r.Label = "scale", &l
	if l.IsPrice {
		r.Price = &l.Price
		r.Quantity = 0
	} else {
		r.Quantity = qty.FromMilli(l.Milli)
	}
	return r, err
}

// ScanResult is a scanned code with the catalog item it stands for.
type ScanResult struct {
	Resolved
	Item CatalogItem `json:"item"`
}

// Scan looks up a code at a till.
func (s *Service) Scan(ctx context.Context, userID, storeID, code string) (ScanResult, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return ScanResult{}, err
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return ScanResult{}, err
	}
	st, err := settings.Load(ctx, s.pool, businessID)
	if err != nil {
		return ScanResult{}, err
	}
	r, err := Resolve(ctx, s.pool, businessID, st.Scale, code)
	if err != nil {
		return ScanResult{}, err
	}
	it, err := scanCatalogItem(s.pool.QueryRow(ctx, `SELECT `+productCols+catalogExtra+catalogFrom+` AND p.id = $3`, businessID, storeID, r.ProductID))
	if err != nil {
		return ScanResult{}, err
	}
	if err := LoadBarcodes(ctx, s.pool, []*Product{&it.Product}); err != nil {
		return ScanResult{}, err
	}
	if r.Price != nil && it.StorePrice > 0 {
		r.Quantity = qty.FromMilli(money.DivRound(*r.Price*1000, it.StorePrice))
	}
	return ScanResult{Resolved: r, Item: it}, nil
}

// Settings ------------------------------------------------------------------------------------------

// Settings returns the business's retail settings (any member: tills need the scale label format).
func (s *Service) Settings(ctx context.Context, userID, businessID string) (settings.Settings, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return settings.Settings{}, err
	}
	return settings.Load(ctx, s.pool, businessID)
}

func (s *Service) SaveSettings(ctx context.Context, userID, businessID string, in settings.Settings) (settings.Settings, error) {
	if err := s.biz.RequireBusiness(ctx, userID, perm.CanManageCatalog, businessID); err != nil {
		return settings.Settings{}, err
	}
	if err := in.Clean(); err != nil {
		return in, err
	}
	return in, settings.Save(ctx, s.pool, businessID, in)
}
