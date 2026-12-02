package business

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
)

type Store struct {
	ID         string `json:"id"`
	BusinessID string `json:"businessId"`
	Name       string `json:"name"`
	Code       string `json:"code"`
	Address    string `json:"address"`
	Phone      string `json:"phone"`
	Timezone   string `json:"timezone"`
	// A location's own tax registration (one GSTIN per state), region and food licence; blank = the business's.
	Region       string `json:"region"`
	TaxID        string `json:"taxId"`
	FoodLicence  string `json:"foodLicence"`
	RequireShift bool   `json:"requireShift"` // tills here must open a shift before taking money
	// Role is the caller's main role here: their business role (owner/admin) if any, else a store role.
	Role string `json:"role"`
	// Roles are the caller's store roles here (manager, cashier, receptionist…), on top of any business role.
	Roles     []string  `json:"roles"`
	CreatedAt time.Time `json:"createdAt"`
}

// The caller's roles in a store ($1 = user): business owner/admin, and store roles.
const storeSelect = `SELECT s.id, s.business_id, s.name, s.code, s.address, s.phone, s.timezone, s.created_at,
	s.region, s.tax_id, s.food_licence, s.require_shift,
	COALESCE(bm.role, ''),
	ARRAY(SELECT sm.role FROM store_members sm WHERE sm.store_id = s.id AND sm.user_id = $1 ORDER BY sm.role = 'manager' DESC, sm.role)
	FROM stores s
	LEFT JOIN business_members bm ON bm.business_id = s.business_id AND bm.user_id = $1`

const isStaff = `EXISTS (SELECT 1 FROM store_members sm WHERE sm.store_id = s.id AND sm.user_id = $1)`

func scanStore(row pgx.Row) (Store, error) {
	var st Store
	err := row.Scan(&st.ID, &st.BusinessID, &st.Name, &st.Code, &st.Address, &st.Phone, &st.Timezone, &st.CreatedAt,
		&st.Region, &st.TaxID, &st.FoodLicence, &st.RequireShift, &st.Role, &st.Roles)
	if st.Role == "" && len(st.Roles) > 0 {
		st.Role = st.Roles[0]
	}
	return st, err
}

func scanStores(rows pgx.Rows) ([]Store, error) {
	defer rows.Close()
	out := []Store{}
	for rows.Next() {
		st, err := scanStore(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

type StoreInput struct {
	Name         string `json:"name"`
	Code         string `json:"code"`
	Address      string `json:"address"`
	Phone        string `json:"phone"`
	Timezone     string `json:"timezone"`
	Region       string `json:"region"`
	TaxID        string `json:"taxId"`
	FoodLicence  string `json:"foodLicence"`
	RequireShift bool   `json:"requireShift"`
}

var codeRe = regexp.MustCompile(`^[A-Z0-9]{1,8}$`)

func (in *StoreInput) clean() error {
	var err error
	if in.Name, err = cleanName("name", in.Name, 120); err != nil {
		return err
	}
	in.Code = strings.ToUpper(strings.TrimSpace(in.Code))
	if !codeRe.MatchString(in.Code) {
		return apperr.Invalidf("code", "1–8 letters or digits, printed on receipts")
	}
	in.Address = strings.TrimSpace(in.Address)
	in.Phone = strings.TrimSpace(in.Phone)
	if utf8.RuneCountInString(in.Address) > 300 || utf8.RuneCountInString(in.Phone) > 40 {
		return apperr.Invalidf("address", "too long")
	}
	in.Region = strings.TrimSpace(in.Region)
	in.TaxID = strings.ToUpper(strings.TrimSpace(in.TaxID))
	in.FoodLicence = strings.TrimSpace(in.FoodLicence)
	if len(in.Region) > 20 || len(in.TaxID) > 40 || len(in.FoodLicence) > 40 {
		return apperr.Invalidf("taxId", "too long")
	}
	in.Timezone, err = validTimezone(in.Timezone)
	return err
}

// ListStores: everyone who can view the business sees all its stores; store staff see theirs.
func (s *Service) ListStores(ctx context.Context, userID, businessID string) ([]Store, error) {
	if err := s.canSee(ctx, userID, businessID); err != nil {
		return nil, err
	}
	all, err := s.authz.Check(ctx, authz.User(userID), string(authz.CanView), authz.Business(businessID))
	if err != nil {
		return nil, err
	}
	q := storeSelect + ` WHERE s.business_id = $2`
	if !all {
		q += ` AND ` + isStaff
	}
	rows, err := s.pool.Query(ctx, q+` ORDER BY s.created_at`, userID, businessID)
	if err != nil {
		return nil, err
	}
	return scanStores(rows)
}

// MyStores lists every store the user works in, across businesses.
func (s *Service) MyStores(ctx context.Context, userID string) ([]Store, error) {
	rows, err := s.pool.Query(ctx, storeSelect+` WHERE bm.user_id IS NOT NULL OR `+isStaff+`
		ORDER BY s.business_id, s.created_at`, userID)
	if err != nil {
		return nil, err
	}
	return scanStores(rows)
}

// CreateStore adds a location if the plan allows another one (limit "stores"; free: 1).
func (s *Service) CreateStore(ctx context.Context, userID, businessID string, in StoreInput) (Store, error) {
	if !apperr.IsUUID(businessID) {
		return Store{}, apperr.ErrNotFound
	}
	if err := authz.Require(ctx, s.authz, userID, authz.CanManageStores, authz.Business(businessID)); err != nil {
		return Store{}, err
	}
	if err := in.clean(); err != nil {
		return Store{}, err
	}
	var id string
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		err := s.CheckLimit(ctx, tx, businessID, "stores", func() (n int, err error) {
			err = tx.QueryRow(ctx, `SELECT count(*) FROM stores WHERE business_id = $1`, businessID).Scan(&n)
			return n, err
		})
		if err != nil {
			return err
		}
		err = tx.QueryRow(ctx, `INSERT INTO stores (business_id, name, code, address, phone, timezone, region, tax_id, food_licence, require_shift)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`, businessID, in.Name, in.Code, in.Address, in.Phone, in.Timezone,
			in.Region, in.TaxID, in.FoodLicence, in.RequireShift).Scan(&id)
		if _, ok := apperr.UniqueViolation(err); ok {
			return &apperr.Conflict{Field: "code", Message: "another store already uses this code"}
		}
		if err != nil {
			return err
		}
		return authz.Enqueue(ctx, tx, []authz.Tuple{{User: authz.Business(businessID), Relation: "business", Object: authz.Store(id)}}, nil)
	})
	if err != nil {
		return Store{}, err
	}
	s.fga.Flush(ctx)
	return s.store(ctx, userID, id)
}

// GetStore returns a store to anyone who can view it.
func (s *Service) GetStore(ctx context.Context, userID, id string) (Store, error) {
	if err := s.RequireStore(ctx, userID, authz.CanView, id); err != nil {
		return Store{}, err
	}
	return s.store(ctx, userID, id)
}

func (s *Service) store(ctx context.Context, userID, id string) (Store, error) {
	st, err := scanStore(s.pool.QueryRow(ctx, storeSelect+` WHERE s.id = $2`, userID, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return st, apperr.ErrNotFound
	}
	return st, err
}

func (s *Service) UpdateStore(ctx context.Context, userID, id string, in StoreInput) (Store, error) {
	if err := s.RequireStore(ctx, userID, authz.CanManageStore, id); err != nil {
		return Store{}, err
	}
	if err := in.clean(); err != nil {
		return Store{}, err
	}
	_, err := s.pool.Exec(ctx, `UPDATE stores SET name = $2, code = $3, address = $4, phone = $5, timezone = $6,
		region = $7, tax_id = $8, food_licence = $9, require_shift = $10, updated_at = now()
		WHERE id = $1`, id, in.Name, in.Code, in.Address, in.Phone, in.Timezone, in.Region, in.TaxID, in.FoodLicence, in.RequireShift)
	if _, ok := apperr.UniqueViolation(err); ok {
		return Store{}, &apperr.Conflict{Field: "code", Message: "another store already uses this code"}
	}
	if err != nil {
		return Store{}, err
	}
	return s.store(ctx, userID, id)
}

// RequireStore checks a store permission. A store the caller can't view is "not found".
func (s *Service) RequireStore(ctx context.Context, userID string, rel authz.Relation, storeID string) error {
	if !apperr.IsUUID(storeID) {
		return apperr.ErrNotFound
	}
	ok, err := s.authz.Check(ctx, authz.User(userID), string(rel), authz.Store(storeID))
	if err != nil {
		return err
	}
	if ok {
		return nil
	}
	if rel != authz.CanView {
		if canView, err := s.authz.Check(ctx, authz.User(userID), string(authz.CanView), authz.Store(storeID)); err == nil && canView {
			return apperr.ErrForbidden
		}
	}
	return apperr.ErrNotFound
}

// RequireBusiness checks a business permission. A business the caller can't view is "not found".
func (s *Service) RequireBusiness(ctx context.Context, userID string, rel authz.Relation, businessID string) error {
	if !apperr.IsUUID(businessID) {
		return apperr.ErrNotFound
	}
	ok, err := s.authz.Check(ctx, authz.User(userID), string(rel), authz.Business(businessID))
	if err != nil {
		return err
	}
	if ok {
		return nil
	}
	if s.canSee(ctx, userID, businessID) == nil {
		return apperr.ErrForbidden
	}
	return apperr.ErrNotFound
}

// StoreBusiness returns the business of a store.
func (s *Service) StoreBusiness(ctx context.Context, storeID string) (string, error) {
	var bid string
	err := s.pool.QueryRow(ctx, `SELECT business_id FROM stores WHERE id = $1`, storeID).Scan(&bid)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", apperr.ErrNotFound
	}
	return bid, err
}
