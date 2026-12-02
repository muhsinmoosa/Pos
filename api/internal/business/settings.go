package business

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business/accounting"
	"github.com/muhsinmoosa/pos/api/internal/business/einvoice"
	"github.com/muhsinmoosa/pos/api/internal/business/messaging"
	"github.com/muhsinmoosa/pos/api/internal/business/payments"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Integrations are the outside services the growth features use, configured by the server (cmd/api), not by
// businesses: message providers per channel, e-invoice providers and card terminals by name.
type Integrations struct {
	Messaging map[string]messaging.Provider // "whatsapp", "sms"
	EInvoice  map[string]einvoice.Provider  // "sandbox", "gsp"
	Terminals map[string]payments.Terminal  // "sandbox", "pinelabs"…
}

// DevIntegrations are safe for development and tests: messages are only logged, e-invoices and card payments go to
// sandboxes.
func DevIntegrations() Integrations {
	l := &messaging.Log{}
	return Integrations{
		Messaging: map[string]messaging.Provider{"whatsapp": l, "sms": l},
		EInvoice:  map[string]einvoice.Provider{"sandbox": einvoice.Sandbox{}},
		Terminals: map[string]payments.Terminal{"sandbox": &payments.Sandbox{}},
	}
}

// SetIntegrations replaces the providers (call once at start-up).
func (s *Service) SetIntegrations(in Integrations) {
	slog.Info("integrations", "channels", keys(in.Messaging), "einvoice", keys(in.EInvoice), "terminals", keys(in.Terminals))
	s.integ = in
}

func keys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// LoyaltySettings: customers earn one point per SpendPerPoint minor units spent, and a point pays PointValue minor
// units. Points earned expire after ExpiryDays (0 = never).
type LoyaltySettings struct {
	Enabled       bool  `json:"enabled"`
	SpendPerPoint int64 `json:"spendPerPoint"` // e.g. 10000 = 1 point per ₹100 / $100
	PointValue    int64 `json:"pointValue"`    // e.g. 100 = a point is worth ₹1 / $1
	MinRedeem     int64 `json:"minRedeem"`     // fewest points used at once
	ExpiryDays    int   `json:"expiryDays"`
}

type MessagingSettings struct {
	Enabled     bool   `json:"enabled"`
	Channel     string `json:"channel"`     // whatsapp | sms
	AutoReceipt bool   `json:"autoReceipt"` // send the bill to opted-in customers after every sale
}

// EInvoiceSettings: India requires IRN e-invoices above an aggregate turnover threshold (₹5 crore since Aug 2023;
// check gst.gov.in); Saudi VAT-registered sellers print the ZATCA QR on simplified invoices.
type EInvoiceSettings struct {
	Enabled  bool   `json:"enabled"`
	Provider string `json:"provider"` // India: the GSP ("sandbox" in development)
	UserName string `json:"userName"` // the business's API user at the provider
	EWayBill bool   `json:"ewayBill"` // offer e-way bills for goods over ₹50,000
}

type AccountingSettings struct {
	Company string             `json:"company"` // company name in Tally; default the legal name
	Ledgers accounting.Ledgers `json:"ledgers"`
}

type PaymentSettings struct {
	UPIVPA     string `json:"upiVpa"`     // UPI ID for dynamic QR codes, e.g. kochimart@okaxis
	UPIPayee   string `json:"upiPayee"`   // name shown in the payer's app; default the business name
	Terminal   string `json:"terminal"`   // card terminal provider, "" = none
	TerminalID string `json:"terminalId"` // the device at the counter, as the provider knows it
}

// GrowthSettings are a business's settings for loyalty, messages, e-invoices, accounting export and payments, plus
// what this server offers.
type GrowthSettings struct {
	Loyalty    LoyaltySettings    `json:"loyalty"`
	Messaging  MessagingSettings  `json:"messaging"`
	EInvoice   EInvoiceSettings   `json:"einvoice"`
	Accounting AccountingSettings `json:"accounting"`
	Payments   PaymentSettings    `json:"payments"`
	Available  struct {
		Channels          []string `json:"channels"`
		EInvoiceProviders []string `json:"einvoiceProviders"`
		Terminals         []string `json:"terminals"`
		LedgerRoles       []string `json:"ledgerRoles"`
		EInvoiceKind      string   `json:"einvoiceKind"` // what e-invoicing means in the business's country, "" = none built in
	} `json:"available"`
}

func defaultGrowth() GrowthSettings {
	return GrowthSettings{
		Loyalty:    LoyaltySettings{SpendPerPoint: 10000, PointValue: 100, MinRedeem: 10, ExpiryDays: 365},
		Messaging:  MessagingSettings{Channel: "whatsapp"},
		Accounting: AccountingSettings{Ledgers: accounting.Ledgers{}},
	}
}

// growth reads a business's settings (defaults where none are saved).
func (s *Service) growth(ctx context.Context, q module.Querier, businessID string) (GrowthSettings, error) {
	g := defaultGrowth()
	var l, m, e, a, p []byte
	var country string
	err := q.QueryRow(ctx, `SELECT COALESCE(gs.loyalty, '{}'), COALESCE(gs.messaging, '{}'), COALESCE(gs.einvoice, '{}'),
		COALESCE(gs.accounting, '{}'), COALESCE(gs.payments, '{}'), b.country
		FROM businesses b LEFT JOIN business_settings gs ON gs.business_id = b.id WHERE b.id = $1`, businessID).
		Scan(&l, &m, &e, &a, &p, &country)
	if err != nil {
		return g, err
	}
	for _, x := range []struct {
		raw []byte
		v   any
	}{{l, &g.Loyalty}, {m, &g.Messaging}, {e, &g.EInvoice}, {a, &g.Accounting}, {p, &g.Payments}} {
		if err := json.Unmarshal(x.raw, x.v); err != nil {
			return g, err
		}
	}
	if g.Accounting.Ledgers == nil {
		g.Accounting.Ledgers = accounting.Ledgers{}
	}
	g.Available.Channels = keys(s.integ.Messaging)
	g.Available.EInvoiceProviders = keys(s.integ.EInvoice)
	g.Available.Terminals = keys(s.integ.Terminals)
	g.Available.LedgerRoles = accounting.Roles
	g.Available.EInvoiceKind = einvoice.KindFor(country)
	return g, nil
}

// GrowthSettings: anyone working for the business reads them (the till needs loyalty and payment settings).
func (s *Service) GrowthSettings(ctx context.Context, userID, businessID string) (GrowthSettings, error) {
	if err := s.canSee(ctx, userID, businessID); err != nil {
		return GrowthSettings{}, err
	}
	return s.growth(ctx, s.pool, businessID)
}

// UpdateGrowthSettings replaces one section (loyalty, messaging, einvoice, accounting, payments); owners/admins.
func (s *Service) UpdateGrowthSettings(ctx context.Context, userID, businessID, section string, raw json.RawMessage) (GrowthSettings, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageBusiness, businessID); err != nil {
		return GrowthSettings{}, err
	}
	var v any
	var err error
	switch section {
	case "loyalty":
		var l LoyaltySettings
		if err = strictJSON(raw, &l); err == nil {
			err = l.clean()
		}
		v = l
	case "messaging":
		var m MessagingSettings
		if err = strictJSON(raw, &m); err == nil {
			err = s.cleanMessaging(&m)
		}
		v = m
	case "einvoice":
		var e EInvoiceSettings
		if err = strictJSON(raw, &e); err == nil {
			err = s.cleanEInvoice(&e)
		}
		v = e
	case "accounting":
		var a AccountingSettings
		if err = strictJSON(raw, &a); err == nil {
			err = a.clean()
		}
		v = a
	case "payments":
		var p PaymentSettings
		if err = strictJSON(raw, &p); err == nil {
			err = s.cleanPayments(&p)
		}
		v = p
	default:
		return GrowthSettings{}, apperr.ErrNotFound
	}
	if err != nil {
		return GrowthSettings{}, err
	}
	data, _ := json.Marshal(v)
	// section is one of the fixed names above, so it is safe as a column name.
	if _, err := s.pool.Exec(ctx, `INSERT INTO business_settings (business_id, `+section+`) VALUES ($1, $2)
		ON CONFLICT (business_id) DO UPDATE SET `+section+` = EXCLUDED.`+section+`, updated_at = now()`, businessID, data); err != nil {
		return GrowthSettings{}, err
	}
	return s.growth(ctx, s.pool, businessID)
}

func strictJSON(raw json.RawMessage, v any) error {
	if err := json.Unmarshal(raw, v); err != nil {
		return apperr.Invalidf("body", "invalid JSON for these settings")
	}
	return nil
}

func (l *LoyaltySettings) clean() error {
	switch {
	case l.SpendPerPoint <= 0:
		return apperr.Invalidf("spendPerPoint", "must be more than zero")
	case l.PointValue <= 0:
		return apperr.Invalidf("pointValue", "must be more than zero")
	case l.MinRedeem < 0:
		return apperr.Invalidf("minRedeem", "can't be negative")
	case l.ExpiryDays < 0 || l.ExpiryDays > 3650:
		return apperr.Invalidf("expiryDays", "0 (never) to 3650")
	}
	return nil
}

func (s *Service) cleanMessaging(m *MessagingSettings) error {
	if m.Channel == "" {
		m.Channel = "whatsapp"
	}
	if m.Channel != "whatsapp" && m.Channel != "sms" {
		return apperr.Invalidf("channel", "whatsapp or sms")
	}
	if m.Enabled && s.integ.Messaging[m.Channel] == nil {
		return apperr.Invalidf("channel", "this server has no "+m.Channel+" provider")
	}
	return nil
}

func (s *Service) cleanEInvoice(e *EInvoiceSettings) error {
	e.UserName = strings.TrimSpace(e.UserName)
	if e.Provider != "" && s.integ.EInvoice[e.Provider] == nil {
		return apperr.Invalidf("provider", "not offered by this server")
	}
	if utf8.RuneCountInString(e.UserName) > 100 {
		return apperr.Invalidf("userName", "too long")
	}
	return nil
}

func (a *AccountingSettings) clean() error {
	a.Company = strings.TrimSpace(a.Company)
	if utf8.RuneCountInString(a.Company) > 120 {
		return apperr.Invalidf("company", "too long")
	}
	out := accounting.Ledgers{}
	for role, name := range a.Ledgers {
		name = strings.TrimSpace(name)
		if !slices.Contains(accounting.Roles, role) && !strings.HasPrefix(role, "tax:") {
			return apperr.Invalidf("ledgers", "unknown role "+role)
		}
		if utf8.RuneCountInString(name) > 100 {
			return apperr.Invalidf("ledgers", "ledger name too long")
		}
		if name != "" {
			out[role] = name
		}
	}
	a.Ledgers = out
	return nil
}

func (s *Service) cleanPayments(p *PaymentSettings) error {
	p.UPIVPA = strings.TrimSpace(p.UPIVPA)
	p.UPIPayee = strings.TrimSpace(p.UPIPayee)
	p.TerminalID = strings.TrimSpace(p.TerminalID)
	if p.UPIVPA != "" && !payments.ValidVPA(p.UPIVPA) {
		return apperr.Invalidf("upiVpa", "a UPI ID looks like name@bank")
	}
	if p.Terminal != "" && s.integ.Terminals[p.Terminal] == nil {
		return apperr.Invalidf("terminal", "not offered by this server")
	}
	if utf8.RuneCountInString(p.UPIPayee) > 60 || len(p.TerminalID) > 60 {
		return apperr.Invalidf("upiPayee", "too long")
	}
	return nil
}

// Growth is the module-facing read of a business's growth settings (no permission check; inside a transaction
// pass the tx): e.g. Loyalty.Enabled to offer "Pay with points", Payments.UPIVPA for the QR button.
func (s *Service) Growth(ctx context.Context, q module.Querier, businessID string) (GrowthSettings, error) {
	return s.growth(ctx, q, businessID)
}
