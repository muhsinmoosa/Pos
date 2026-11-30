// Package business manages businesses (tenants), their stores, staff and plan limits.
package business

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/plans"
)

// Flusher applies queued OpenFGA changes right after a commit (authz.Outbox).
type Flusher interface{ Flush(ctx context.Context) }

type Service struct {
	pool  *pgxpool.Pool
	authz authz.Checker
	fga   Flusher
}

func NewService(pool *pgxpool.Pool, a authz.Checker, f Flusher) *Service {
	return &Service{pool: pool, authz: a, fga: f}
}

type Usage struct {
	Stores         int `json:"stores"`
	ActiveProducts int `json:"activeProducts"`
}

type Business struct {
	ID               string     `json:"id"`
	Name             string     `json:"name"`
	Currency         string     `json:"currency"`
	Plan             string     `json:"plan"`
	Limits           plans.Plan `json:"limits"`
	Usage            Usage      `json:"usage"`
	PricesIncludeTax bool       `json:"pricesIncludeTax"`
	ReceiptFooter    string     `json:"receiptFooter"`
	Role             string     `json:"role,omitempty"`
	CreatedAt        time.Time  `json:"createdAt"`
}

const businessCols = `b.id, b.name, b.currency, b.plan, b.prices_include_tax, b.receipt_footer, b.created_at,
	(SELECT count(*) FROM stores s WHERE s.business_id = b.id),
	(SELECT count(*) FROM products p WHERE p.business_id = b.id AND p.active)`

func scanBusiness(row pgx.Row, extra ...any) (Business, error) {
	var b Business
	dest := append([]any{&b.ID, &b.Name, &b.Currency, &b.Plan, &b.PricesIncludeTax, &b.ReceiptFooter, &b.CreatedAt,
		&b.Usage.Stores, &b.Usage.ActiveProducts}, extra...)
	if err := row.Scan(dest...); err != nil {
		return b, err
	}
	b.Limits = plans.Get(b.Plan)
	return b, nil
}

type CreateInput struct {
	Name             string `json:"name"`
	Currency         string `json:"currency"`
	PricesIncludeTax *bool  `json:"pricesIncludeTax"`
	StoreName        string `json:"storeName"`
	Timezone         string `json:"timezone"`
}

func cleanName(field, s string, max int) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", apperr.Invalidf(field, "required")
	}
	if utf8.RuneCountInString(s) > max {
		return "", apperr.Invalidf(field, "too long")
	}
	return s, nil
}

func validTimezone(tz string) (string, error) {
	if tz == "" {
		return "UTC", nil
	}
	if _, err := time.LoadLocation(tz); err != nil {
		return "", apperr.Invalidf("timezone", "unknown time zone")
	}
	return tz, nil
}

// Create makes a business owned by the caller, on the free plan, with an optional first store.
func (s *Service) Create(ctx context.Context, userID string, in CreateInput) (Business, error) {
	name, err := cleanName("name", in.Name, 120)
	if err != nil {
		return Business{}, err
	}
	currency := strings.ToUpper(strings.TrimSpace(in.Currency))
	if currency == "" {
		currency = "INR"
	}
	if len(currency) != 3 || strings.Trim(currency, "ABCDEFGHIJKLMNOPQRSTUVWXYZ") != "" {
		return Business{}, apperr.Invalidf("currency", "ISO 4217 code, e.g. INR")
	}
	includeTax := true
	if in.PricesIncludeTax != nil {
		includeTax = *in.PricesIncludeTax
	}
	tz, err := validTimezone(in.Timezone)
	if err != nil {
		return Business{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `INSERT INTO businesses (name, currency, prices_include_tax, created_by)
			VALUES ($1, $2, $3, $4) RETURNING id`, name, currency, includeTax, userID).Scan(&id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')`, id, userID); err != nil {
			return err
		}
		writes := []authz.Tuple{
			{User: authz.User(userID), Relation: "owner", Object: authz.Business(id)},
			{User: authz.PlatformObject, Relation: "platform", Object: authz.Business(id)},
		}
		if storeName := strings.TrimSpace(in.StoreName); storeName != "" {
			if utf8.RuneCountInString(storeName) > 120 {
				return apperr.Invalidf("storeName", "too long")
			}
			var sid string
			if err := tx.QueryRow(ctx, `INSERT INTO stores (business_id, name, code, timezone) VALUES ($1, $2, 'MAIN', $3) RETURNING id`,
				id, storeName, tz).Scan(&sid); err != nil {
				return err
			}
			writes = append(writes, authz.Tuple{User: authz.Business(id), Relation: "business", Object: authz.Store(sid)})
		}
		return authz.Enqueue(ctx, tx, writes, nil)
	})
	if err != nil {
		return Business{}, err
	}
	s.fga.Flush(ctx)
	return s.get(ctx, userID, id)
}

// Get returns the business to anyone who can view it or works in one of its stores.
func (s *Service) Get(ctx context.Context, userID, id string) (Business, error) {
	if !apperr.IsUUID(id) {
		return Business{}, apperr.ErrNotFound
	}
	if err := s.canSee(ctx, userID, id); err != nil {
		return Business{}, err
	}
	return s.get(ctx, userID, id)
}

func (s *Service) canSee(ctx context.Context, userID, id string) error {
	ok, err := s.authz.Check(ctx, authz.User(userID), string(authz.CanView), authz.Business(id))
	if err != nil {
		return err
	}
	if ok {
		return nil
	}
	var member bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM store_members m JOIN stores st ON st.id = m.store_id
		WHERE st.business_id = $1 AND m.user_id = $2)`, id, userID).Scan(&member); err != nil {
		return err
	}
	if !member {
		return apperr.ErrNotFound // don't reveal that it exists
	}
	return nil
}

func (s *Service) get(ctx context.Context, userID, id string) (Business, error) {
	var role *string
	b, err := scanBusiness(s.pool.QueryRow(ctx, `SELECT `+businessCols+`,
		(SELECT role FROM business_members WHERE business_id = b.id AND user_id = $2)
		FROM businesses b WHERE b.id = $1`, id, userID), &role)
	if errors.Is(err, pgx.ErrNoRows) {
		return b, apperr.ErrNotFound
	}
	if role != nil {
		b.Role = *role
	}
	return b, err
}

type UpdateInput struct {
	Name             string `json:"name"`
	PricesIncludeTax bool   `json:"pricesIncludeTax"`
	ReceiptFooter    string `json:"receiptFooter"`
}

func (s *Service) Update(ctx context.Context, userID, id string, in UpdateInput) (Business, error) {
	if !apperr.IsUUID(id) {
		return Business{}, apperr.ErrNotFound
	}
	if err := authz.Require(ctx, s.authz, userID, authz.CanManageBusiness, authz.Business(id)); err != nil {
		return Business{}, err
	}
	name, err := cleanName("name", in.Name, 120)
	if err != nil {
		return Business{}, err
	}
	if utf8.RuneCountInString(in.ReceiptFooter) > 500 {
		return Business{}, apperr.Invalidf("receiptFooter", "too long")
	}
	if _, err := s.pool.Exec(ctx, `UPDATE businesses SET name = $2, prices_include_tax = $3, receipt_footer = $4, updated_at = now()
		WHERE id = $1`, id, name, in.PricesIncludeTax, strings.TrimSpace(in.ReceiptFooter)); err != nil {
		return Business{}, err
	}
	return s.get(ctx, userID, id)
}

// Settings the till needs (currency, tax mode) for a business.
type Settings struct {
	ID               string
	Currency         string
	PricesIncludeTax bool
	Plan             plans.Plan
}

func (s *Service) Settings(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, id string) (Settings, error) {
	var st Settings
	var plan string
	err := q.QueryRow(ctx, `SELECT id, currency, prices_include_tax, plan FROM businesses WHERE id = $1`, id).
		Scan(&st.ID, &st.Currency, &st.PricesIncludeTax, &plan)
	st.Plan = plans.Get(plan)
	return st, err
}

// SetPlan changes a business's plan (platform operators; billing integration calls this too).
// Downgrading never deletes anything: extra stores keep working, but no new store or active product can be
// added until usage is under the free limits.
func (s *Service) SetPlan(ctx context.Context, userID, id, plan string) (Business, error) {
	if err := authz.Require(ctx, s.authz, userID, authz.CanManagePlans, authz.PlatformObject); err != nil {
		return Business{}, err
	}
	if !apperr.IsUUID(id) {
		return Business{}, apperr.ErrNotFound
	}
	if !plans.Valid(plan) {
		return Business{}, apperr.Invalidf("plan", "free or pro")
	}
	tag, err := s.pool.Exec(ctx, `UPDATE businesses SET plan = $2, updated_at = now() WHERE id = $1`, id, plan)
	if err != nil {
		return Business{}, err
	}
	if tag.RowsAffected() == 0 {
		return Business{}, apperr.ErrNotFound
	}
	return s.get(ctx, userID, id)
}

// Search lists businesses for platform operators.
func (s *Service) Search(ctx context.Context, userID, q string, limit, offset int) ([]Business, int, error) {
	if err := authz.Require(ctx, s.authz, userID, authz.CanViewBusinesses, authz.PlatformObject); err != nil {
		return nil, 0, err
	}
	pattern := "%" + strings.ToLower(strings.TrimSpace(q)) + "%"
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM businesses b WHERE lower(b.name) LIKE $1`, pattern).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+businessCols+` FROM businesses b WHERE lower(b.name) LIKE $1
		ORDER BY b.created_at DESC LIMIT $2 OFFSET $3`, pattern, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []Business{}
	for rows.Next() {
		b, err := scanBusiness(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, b)
	}
	return out, total, rows.Err()
}

// Mine lists the businesses the user belongs to or works in (store staff get them without a role).
func (s *Service) Mine(ctx context.Context, userID string) ([]Business, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+businessCols+`, bm.role FROM businesses b
		LEFT JOIN business_members bm ON bm.business_id = b.id AND bm.user_id = $1
		WHERE bm.user_id IS NOT NULL OR EXISTS (SELECT 1 FROM store_members m JOIN stores st ON st.id = m.store_id
			WHERE st.business_id = b.id AND m.user_id = $1)
		ORDER BY b.created_at`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Business{}
	for rows.Next() {
		var role *string
		b, err := scanBusiness(rows, &role)
		if err != nil {
			return nil, err
		}
		if role != nil {
			b.Role = *role
		}
		out = append(out, b)
	}
	return out, rows.Err()
}
