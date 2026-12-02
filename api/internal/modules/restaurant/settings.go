package restaurant

import (
	"context"
	"strings"
	"unicode/utf8"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
)

// Settings are an outlet's billing rules, and whether it is a central kitchen.
type Settings struct {
	// Service charge in basis points of the food's value before tax (1000 = 10%), added to orders of
	// ServiceChargeTypes when they open; staff can take it off an order. 0 = none.
	ServiceChargeBps   int      `json:"serviceChargeBps"`
	ServiceChargeTypes []string `json:"serviceChargeTypes"` // dine_in, takeaway, delivery
	// The tax on the service charge (a core tax rate), "" = not taxed; and its tax code (SAC).
	ServiceChargeTaxRateID string `json:"serviceChargeTaxRateId"`
	ServiceChargeTaxCode   string `json:"serviceChargeTaxCode"`
	// Bill discounts above this need a manager (can_approve or a manager's PIN).
	DiscountApprovalBps int `json:"discountApprovalBps"`
	// Guests may order from the QR code on their table (their items wait for a waiter to accept).
	QROrdering bool `json:"qrOrdering"`
	// This outlet is a central kitchen: the business's other outlets send it indents, and it dispatches to them.
	CentralKitchen bool `json:"centralKitchen"`
}

func (s *Service) settings(ctx context.Context, q querier, storeID string) (Settings, error) {
	st := Settings{ServiceChargeTypes: []string{"dine_in"}, DiscountApprovalBps: 1000}
	var rate *string
	err := q.QueryRow(ctx, `SELECT service_charge_bps, service_charge_types, service_charge_rate_id, service_charge_tax_code,
		discount_approval_bps, qr_ordering, central_kitchen FROM restaurant_settings WHERE store_id = $1`, storeID).
		Scan(&st.ServiceChargeBps, &st.ServiceChargeTypes, &rate, &st.ServiceChargeTaxCode, &st.DiscountApprovalBps, &st.QROrdering,
			&st.CentralKitchen)
	if err != nil && !isNoRows(err) {
		return st, err
	}
	if rate != nil {
		st.ServiceChargeTaxRateID = *rate
	}
	return st, nil
}

// OutletSettings returns an outlet's billing rules (anyone working there: the till applies them).
func (s *Service) OutletSettings(ctx context.Context, userID, storeID string) (Settings, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return Settings{}, err
	}
	return s.settings(ctx, s.pool, storeID)
}

// SaveSettings changes an outlet's billing rules (managers).
func (s *Service) SaveSettings(ctx context.Context, userID, storeID string, in Settings) (Settings, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return Settings{}, err
	}
	if in.ServiceChargeBps < 0 || in.ServiceChargeBps > 5000 {
		return Settings{}, apperr.Invalidf("serviceChargeBps", "0–50%")
	}
	if in.DiscountApprovalBps < 0 || in.DiscountApprovalBps > 10000 {
		return Settings{}, apperr.Invalidf("discountApprovalBps", "0–100%")
	}
	types := []string{}
	for _, t := range in.ServiceChargeTypes {
		if !orderTypes[t] {
			return Settings{}, apperr.Invalidf("serviceChargeTypes", "dine_in, takeaway or delivery")
		}
		types = append(types, t)
	}
	in.ServiceChargeTypes = types
	in.ServiceChargeTaxCode = strings.TrimSpace(in.ServiceChargeTaxCode)
	if utf8.RuneCountInString(in.ServiceChargeTaxCode) > 20 {
		return Settings{}, apperr.Invalidf("serviceChargeTaxCode", "up to 20 characters")
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Settings{}, err
	}
	if err := s.biz.CheckTaxRate(ctx, s.pool, bid, in.ServiceChargeTaxRateID); err != nil {
		return Settings{}, apperr.Invalidf("serviceChargeTaxRateId", "unknown tax rate")
	}
	var rate *string
	if in.ServiceChargeTaxRateID != "" {
		rate = &in.ServiceChargeTaxRateID
	}
	_, err = s.pool.Exec(ctx, `INSERT INTO restaurant_settings (store_id, service_charge_bps, service_charge_types, service_charge_rate_id,
		service_charge_tax_code, discount_approval_bps, qr_ordering, central_kitchen) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (store_id) DO UPDATE SET service_charge_bps = $2, service_charge_types = $3, service_charge_rate_id = $4,
		service_charge_tax_code = $5, discount_approval_bps = $6, qr_ordering = $7, central_kitchen = $8`,
		storeID, in.ServiceChargeBps, in.ServiceChargeTypes, rate, in.ServiceChargeTaxCode, in.DiscountApprovalBps, in.QROrdering,
		in.CentralKitchen)
	if err != nil {
		return Settings{}, err
	}
	return s.settings(ctx, s.pool, storeID)
}
