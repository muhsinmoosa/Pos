package business

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

// Tax rates are business-wide. Items (products, dishes) point at one; modules turn it into line taxes with
// tax.Compute and the seller/buyer regions.

const rateCols = `id, name, components, inter_components, archived`

func scanRate(row pgx.Row) (tax.Rate, error) {
	var r tax.Rate
	var comps, inter []byte
	if err := row.Scan(&r.ID, &r.Name, &comps, &inter, &r.Archived); err != nil {
		return r, err
	}
	if err := json.Unmarshal(comps, &r.Components); err != nil {
		return r, err
	}
	if len(inter) > 0 {
		if err := json.Unmarshal(inter, &r.Inter); err != nil {
			return r, err
		}
	}
	return r, nil
}

func insertRates(ctx context.Context, tx pgx.Tx, businessID string, rates []tax.Rate) error {
	for _, r := range rates {
		if _, err := tx.Exec(ctx, `INSERT INTO tax_rates (business_id, name, components, inter_components) VALUES ($1, $2, $3, $4)`,
			businessID, r.Name, tax.JSON(r.Components), tax.JSON(r.Inter)); err != nil {
			return err
		}
	}
	return nil
}

// TaxRates lists a business's rates to anyone who works there (tills need them).
func (s *Service) TaxRates(ctx context.Context, userID, businessID string) ([]tax.Rate, error) {
	if err := s.canSee(ctx, userID, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+rateCols+` FROM tax_rates WHERE business_id = $1 ORDER BY archived,
		(SELECT COALESCE(sum((c->>'rateBps')::int), 0) FROM jsonb_array_elements(components) c), name`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []tax.Rate{}
	for rows.Next() {
		r, err := scanRate(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

type RateInput struct {
	Name       string          `json:"name"`
	Components []tax.Component `json:"components"`
	Inter      []tax.Component `json:"interComponents"`
	Archived   bool            `json:"archived"`
}

func (in *RateInput) clean() error {
	var err error
	if in.Name, err = cleanName("name", in.Name, 60); err != nil {
		return err
	}
	if in.Components, err = tax.Clean("components", in.Components, true); err != nil {
		return err
	}
	in.Inter, err = tax.Clean("interComponents", in.Inter, false)
	return err
}

func (s *Service) CreateTaxRate(ctx context.Context, userID, businessID string, in RateInput) (tax.Rate, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageBusiness, businessID); err != nil {
		return tax.Rate{}, err
	}
	if err := in.clean(); err != nil {
		return tax.Rate{}, err
	}
	return scanRate(s.pool.QueryRow(ctx, `INSERT INTO tax_rates (business_id, name, components, inter_components)
		VALUES ($1, $2, $3, $4) RETURNING `+rateCols, businessID, in.Name, tax.JSON(in.Components), tax.JSON(in.Inter)))
}

// UpdateTaxRate changes a rate for future sales; past sales keep the taxes they were made with.
func (s *Service) UpdateTaxRate(ctx context.Context, userID, businessID, id string, in RateInput) (tax.Rate, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageBusiness, businessID); err != nil {
		return tax.Rate{}, err
	}
	if !apperr.IsUUID(id) {
		return tax.Rate{}, apperr.ErrNotFound
	}
	if err := in.clean(); err != nil {
		return tax.Rate{}, err
	}
	r, err := scanRate(s.pool.QueryRow(ctx, `UPDATE tax_rates SET name = $3, components = $4, inter_components = $5, archived = $6
		WHERE id = $1 AND business_id = $2 RETURNING `+rateCols, id, businessID, in.Name, tax.JSON(in.Components), tax.JSON(in.Inter), in.Archived))
	if errors.Is(err, pgx.ErrNoRows) {
		return r, apperr.ErrNotFound
	}
	return r, err
}

// ApplyPreset adds a country's ready-made rates (skipping names the business already has) and sets the tax ID's
// name.
func (s *Service) ApplyPreset(ctx context.Context, userID, businessID, country string) ([]tax.Rate, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageBusiness, businessID); err != nil {
		return nil, err
	}
	p := tax.PresetFor(country)
	if !countryRe.MatchString(p.Country) {
		return nil, apperr.Invalidf("country", "two-letter country code, e.g. IN")
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var fresh []tax.Rate
		for _, r := range p.Rates {
			var exists bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM tax_rates WHERE business_id = $1 AND name = $2)`, businessID, r.Name).Scan(&exists); err != nil {
				return err
			}
			if !exists {
				fresh = append(fresh, r)
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE businesses SET country = $2, tax_id_label = $3, updated_at = now() WHERE id = $1`,
			businessID, p.Country, p.TaxIDLabel); err != nil {
			return err
		}
		return insertRates(ctx, tx, businessID, fresh)
	})
	if err != nil {
		return nil, err
	}
	return s.TaxRates(ctx, userID, businessID)
}

// TaxRate loads one of a business's rates for a module (IDs come from the module's own rows). An empty ID or an
// unknown one gives ok = false; callers then fall back to the item's legacy single rate.
func (s *Service) TaxRate(ctx context.Context, q module.Querier, businessID, id string) (tax.Rate, bool, error) {
	if id == "" {
		return tax.Rate{}, false, nil
	}
	r, err := scanRate(q.QueryRow(ctx, `SELECT `+rateCols+` FROM tax_rates WHERE id = $1 AND business_id = $2`, id, businessID))
	if errors.Is(err, pgx.ErrNoRows) {
		return r, false, nil
	}
	return r, err == nil, err
}

// CheckTaxRate validates a rate ID a module is about to store on an item ("" is allowed: no rate chosen).
func (s *Service) CheckTaxRate(ctx context.Context, q module.Querier, businessID, id string) error {
	if id == "" {
		return nil
	}
	if !apperr.IsUUID(id) {
		return apperr.Invalidf("taxRateId", "unknown tax rate")
	}
	_, ok, err := s.TaxRate(ctx, q, businessID, id)
	if err == nil && !ok {
		return apperr.Invalidf("taxRateId", "unknown tax rate")
	}
	return err
}
