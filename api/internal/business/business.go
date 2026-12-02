// Package business is the core of the platform: businesses (tenants), their locations (stores), staff, the modules
// each business has turned on, and plan limits. It knows nothing about any industry; modules
// (internal/modules/<id>) build on it through RequireBusiness, RequireStore, CheckLimit and Settings.
package business

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/plans"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

// Flusher applies queued OpenFGA changes right after a commit (authz.Outbox).
type Flusher interface{ Flush(ctx context.Context) }

type Service struct {
	pool  *pgxpool.Pool
	authz authz.Checker
	fga   Flusher
	reg   *module.Registry
	integ Integrations
}

// NewService starts with DevIntegrations (nothing leaves the server); cmd/api calls SetIntegrations from config.
func NewService(pool *pgxpool.Pool, a authz.Checker, f Flusher, reg *module.Registry) *Service {
	return &Service{pool: pool, authz: a, fga: f, reg: reg, integ: DevIntegrations()}
}

// Registry is the module registry the service was built with.
func (s *Service) Registry() *module.Registry { return s.reg }

type Business struct {
	ID               string          `json:"id"`
	Name             string          `json:"name"`
	Currency         string          `json:"currency"`
	Plan             string          `json:"plan"`
	Modules          []string        `json:"modules"`
	Limits           map[string]*int `json:"limits"` // limit key → max on this plan (null = unlimited)
	Usage            map[string]int  `json:"usage"`  // limit key → current count
	PricesIncludeTax bool            `json:"pricesIncludeTax"`
	ReceiptFooter    string          `json:"receiptFooter"`
	Details
	Role      string    `json:"role,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// Details are the legal and tax details printed on invoices.
type Details struct {
	Country     string `json:"country"`    // ISO 3166-1 alpha-2
	LegalName   string `json:"legalName"`  // registered name, if different
	TaxID       string `json:"taxId"`      // GSTIN, VAT number…
	TaxIDLabel  string `json:"taxIdLabel"` // what the country calls it
	Region      string `json:"region"`     // state/province code for place of supply
	Address     string `json:"address"`
	FoodLicence string `json:"foodLicence"` // FSSAI number in India
	RoundTo     int    `json:"roundTo"`     // round bills to this many minor units (100 = whole rupee); 0 = no rounding
}

const businessCols = `b.id, b.name, b.currency, b.plan, b.prices_include_tax, b.receipt_footer, b.created_at,
	b.country, b.legal_name, b.tax_id, b.tax_id_label, b.region, b.address, b.food_licence, b.round_to,
	(SELECT count(*) FROM stores s WHERE s.business_id = b.id),
	ARRAY(SELECT module FROM business_modules m WHERE m.business_id = b.id ORDER BY module)`

func scanBusiness(row pgx.Row, extra ...any) (Business, error) {
	var b Business
	var stores int
	d := &b.Details
	dest := append([]any{&b.ID, &b.Name, &b.Currency, &b.Plan, &b.PricesIncludeTax, &b.ReceiptFooter, &b.CreatedAt,
		&d.Country, &d.LegalName, &d.TaxID, &d.TaxIDLabel, &d.Region, &d.Address, &d.FoodLicence, &d.RoundTo,
		&stores, &b.Modules}, extra...)
	if err := row.Scan(dest...); err != nil {
		return b, err
	}
	b.Usage = map[string]int{"stores": stores}
	return b, nil
}

// fill adds the plan's limits and the modules' usage counts.
func (s *Service) fill(ctx context.Context, b *Business) error {
	b.Limits = s.reg.Plan(plans.ID(b.Plan)).Limits
	usage, err := s.reg.Usage(ctx, s.pool, b.ID, b.Modules)
	if err != nil {
		return err
	}
	for k, v := range usage {
		b.Usage[k] = v
	}
	return nil
}

type CreateInput struct {
	Name             string   `json:"name"`
	Currency         string   `json:"currency"`
	PricesIncludeTax *bool    `json:"pricesIncludeTax"`
	StoreName        string   `json:"storeName"`
	Timezone         string   `json:"timezone"`
	Modules          []string `json:"modules"` // e.g. ["retail"], ["restaurant"], ["restaurant", "retail"]; default ["retail"]
	// Country (ISO 3166-1 alpha-2) picks the starting tax rates and the tax ID's name; prices_include_tax follows
	// the country unless given.
	Country string `json:"country"`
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

func (s *Service) cleanModules(ids []string) ([]string, error) {
	if len(ids) == 0 {
		ids = []string{"retail"}
	}
	var out []string
	for _, id := range ids {
		if !s.reg.Known(id) {
			return nil, apperr.Invalidf("modules", "unknown module "+id)
		}
		if !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out, nil
}

// Create makes a business owned by the caller, on the free plan, with its modules and an optional first location.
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
	country := strings.ToUpper(strings.TrimSpace(in.Country))
	if country != "" && !countryRe.MatchString(country) {
		return Business{}, apperr.Invalidf("country", "two-letter country code, e.g. IN")
	}
	preset := tax.PresetFor(country)
	includeTax := country == "" || preset.Inclusive
	if in.PricesIncludeTax != nil {
		includeTax = *in.PricesIncludeTax
	}
	tz, err := validTimezone(in.Timezone)
	if err != nil {
		return Business{}, err
	}
	mods, err := s.cleanModules(in.Modules)
	if err != nil {
		return Business{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `INSERT INTO businesses (name, currency, prices_include_tax, created_by, country, tax_id_label)
			VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, name, currency, includeTax, userID, country, preset.TaxIDLabel).Scan(&id); err != nil {
			return err
		}
		if country != "" {
			if err := insertRates(ctx, tx, id, preset.Rates); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')`, id, userID); err != nil {
			return err
		}
		for _, m := range mods {
			if _, err := tx.Exec(ctx, `INSERT INTO business_modules (business_id, module) VALUES ($1, $2)`, id, m); err != nil {
				return err
			}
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
	if err != nil {
		return b, err
	}
	if role != nil {
		b.Role = *role
	}
	return b, s.fill(ctx, &b)
}

type UpdateInput struct {
	Name             string `json:"name"`
	PricesIncludeTax bool   `json:"pricesIncludeTax"`
	ReceiptFooter    string `json:"receiptFooter"`
	Details
}

var countryRe = regexp.MustCompile(`^[A-Z]{2}$`)

func (d *Details) clean() error {
	d.Country = strings.ToUpper(strings.TrimSpace(d.Country))
	if d.Country != "" && !countryRe.MatchString(d.Country) {
		return apperr.Invalidf("country", "two-letter country code, e.g. IN")
	}
	for _, f := range []struct {
		name string
		v    *string
		max  int
	}{{"legalName", &d.LegalName, 160}, {"taxId", &d.TaxID, 40}, {"taxIdLabel", &d.TaxIDLabel, 20},
		{"region", &d.Region, 20}, {"address", &d.Address, 400}, {"foodLicence", &d.FoodLicence, 40}} {
		*f.v = strings.TrimSpace(*f.v)
		if utf8.RuneCountInString(*f.v) > f.max {
			return apperr.Invalidf(f.name, "too long")
		}
	}
	d.TaxID = strings.ToUpper(d.TaxID)
	if d.TaxIDLabel == "" {
		d.TaxIDLabel = "Tax ID"
	}
	if d.Country == "IN" && d.TaxID != "" && !gstinRe.MatchString(d.TaxID) {
		return apperr.Invalidf("taxId", "a GSTIN is 15 characters, e.g. 32ABCDE1234F1Z5")
	}
	if d.Country == "IN" && d.TaxID != "" && d.Region == "" {
		d.Region = d.TaxID[:2] // the GSTIN starts with the state code
	}
	if d.RoundTo < 0 || d.RoundTo > 100000 {
		return apperr.Invalidf("roundTo", "0 (off) up to 100000 minor units")
	}
	return nil
}

// gstinRe: 2-digit state, 10-character PAN, entity number, 'Z', check character.
var gstinRe = regexp.MustCompile(`^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]Z[0-9A-Z]$`)

func (s *Service) Update(ctx context.Context, userID, id string, in UpdateInput) (Business, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageBusiness, id); err != nil {
		return Business{}, err
	}
	name, err := cleanName("name", in.Name, 120)
	if err != nil {
		return Business{}, err
	}
	if utf8.RuneCountInString(in.ReceiptFooter) > 500 {
		return Business{}, apperr.Invalidf("receiptFooter", "too long")
	}
	if err := in.Details.clean(); err != nil {
		return Business{}, err
	}
	d := in.Details
	if _, err := s.pool.Exec(ctx, `UPDATE businesses SET name = $2, prices_include_tax = $3, receipt_footer = $4,
		country = $5, legal_name = $6, tax_id = $7, tax_id_label = $8, region = $9, address = $10, food_licence = $11,
		round_to = $12, updated_at = now()
		WHERE id = $1`, id, name, in.PricesIncludeTax, strings.TrimSpace(in.ReceiptFooter),
		d.Country, d.LegalName, d.TaxID, d.TaxIDLabel, d.Region, d.Address, d.FoodLicence, d.RoundTo); err != nil {
		return Business{}, err
	}
	return s.get(ctx, userID, id)
}

// EnableModule turns a module on for a business. Turning it off (DisableModule) keeps its data; its routes answer
// 404 until it is turned on again.
func (s *Service) EnableModule(ctx context.Context, userID, id, mod string) (Business, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageBusiness, id); err != nil {
		return Business{}, err
	}
	if !s.reg.Known(mod) {
		return Business{}, apperr.ErrNotFound
	}
	if _, err := s.pool.Exec(ctx, `INSERT INTO business_modules (business_id, module) VALUES ($1, $2) ON CONFLICT DO NOTHING`, id, mod); err != nil {
		return Business{}, err
	}
	return s.get(ctx, userID, id)
}

func (s *Service) DisableModule(ctx context.Context, userID, id, mod string) (Business, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageBusiness, id); err != nil {
		return Business{}, err
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE`, id); err != nil {
			return err
		}
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM business_modules WHERE business_id = $1 AND module <> $2`, id, mod).Scan(&n); err != nil {
			return err
		}
		if n == 0 {
			return apperr.Invalidf("module", "a business needs at least one module")
		}
		tag, err := tx.Exec(ctx, `DELETE FROM business_modules WHERE business_id = $1 AND module = $2`, id, mod)
		if err == nil && tag.RowsAffected() == 0 {
			return apperr.ErrNotFound
		}
		return err
	})
	if err != nil {
		return Business{}, err
	}
	return s.get(ctx, userID, id)
}

// Settings a module needs about a business (currency, tax mode, plan).
type Settings struct {
	ID               string
	Currency         string
	PricesIncludeTax bool
	Plan             plans.ID
	Country          string
	Region           string // the business's region; a store's own region wins (Seller)
	RoundTo          int64  // bill round-off step in minor units, 0 = none
}

func (s *Service) Settings(ctx context.Context, q module.Querier, id string) (Settings, error) {
	var st Settings
	var plan string
	err := q.QueryRow(ctx, `SELECT id, currency, prices_include_tax, plan, country, region, round_to FROM businesses WHERE id = $1`, id).
		Scan(&st.ID, &st.Currency, &st.PricesIncludeTax, &plan, &st.Country, &st.Region, &st.RoundTo)
	st.Plan = plans.Get(plan).ID
	return st, err
}

// Seller is who sells at a store, for invoices: the store's own registration if it has one, else the business's.
type Seller struct {
	Settings
	Name        string `json:"name"`
	LegalName   string `json:"legalName"`
	TaxID       string `json:"taxId"`
	TaxIDLabel  string `json:"taxIdLabel"`
	Region      string `json:"region"`
	Address     string `json:"address"`
	FoodLicence string `json:"foodLicence"`
	StoreName   string `json:"storeName"`
	StoreCode   string `json:"storeCode"`
}

func (s *Service) Seller(ctx context.Context, q module.Querier, storeID string) (Seller, error) {
	var se Seller
	var plan string
	err := q.QueryRow(ctx, `SELECT b.id, b.currency, b.prices_include_tax, b.plan, b.country, b.round_to,
		b.name, b.legal_name, COALESCE(NULLIF(st.tax_id, ''), b.tax_id), b.tax_id_label,
		COALESCE(NULLIF(st.region, ''), b.region), COALESCE(NULLIF(st.address, ''), b.address),
		COALESCE(NULLIF(st.food_licence, ''), b.food_licence), st.name, st.code
		FROM stores st JOIN businesses b ON b.id = st.business_id WHERE st.id = $1`, storeID).
		Scan(&se.ID, &se.Currency, &se.PricesIncludeTax, &plan, &se.Country, &se.RoundTo,
			&se.Name, &se.LegalName, &se.TaxID, &se.TaxIDLabel, &se.Region, &se.Address, &se.FoodLicence, &se.StoreName, &se.StoreCode)
	if errors.Is(err, pgx.ErrNoRows) {
		return se, apperr.ErrNotFound
	}
	se.Plan = plans.Get(plan).ID
	se.Settings.Region = se.Region
	return se, err
}

// RoundOff is the adjustment that rounds a bill total to the business's step (half away from zero).
func RoundOff(total, step int64) int64 {
	if step <= 1 {
		return 0
	}
	return money.DivRound(total, step)*step - total
}

// CheckLimit enforces a plan limit inside the caller's transaction: it locks the business row (so concurrent
// requests can't both pass), and if the plan limits key, calls count and refuses with a 402 plan_limit when the
// count has reached the maximum. Call it before adding the thing that counts.
func (s *Service) CheckLimit(ctx context.Context, tx pgx.Tx, businessID, key string, count func() (int, error)) error {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE`, businessID); err != nil {
		return err
	}
	st, err := s.Settings(ctx, tx, businessID)
	if err != nil {
		return err
	}
	max := s.reg.Limit(st.Plan, key)
	if max == nil {
		return nil
	}
	n, err := count()
	if err != nil {
		return err
	}
	if n >= *max {
		return &apperr.PlanLimit{Limit: key, Max: *max}
	}
	return nil
}

// SetPlan changes a business's plan (platform operators; a billing integration calls this too). Downgrading never
// deletes anything: what's over the new limits keeps working, but nothing more can be added until usage is under.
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
	out, err := s.collect(ctx, rows, false)
	return out, total, err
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
	return s.collect(ctx, rows, true)
}

func (s *Service) collect(ctx context.Context, rows pgx.Rows, withRole bool) ([]Business, error) {
	out := []Business{}
	for rows.Next() {
		var role *string
		var extra []any
		if withRole {
			extra = append(extra, &role)
		}
		b, err := scanBusiness(rows, extra...)
		if err != nil {
			rows.Close()
			return nil, err
		}
		if role != nil {
			b.Role = *role
		}
		out = append(out, b)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		if err := s.fill(ctx, &out[i]); err != nil {
			return nil, err
		}
	}
	return out, nil
}
