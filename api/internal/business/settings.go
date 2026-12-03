package business

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"regexp"
	"slices"
	"sort"
	"strconv"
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
	Terminals map[string]payments.Terminal  // "sandbox", "pinelabs", "razorpay_pos"
	// Providers that make a UPI QR code and confirm the payment: "sandbox", "razorpay". A business's credentials are
	// saved by provider name, so a name used here and in Terminals must not ask for account fields in both.
	UPIQR map[string]payments.QR
	// Seals businesses' provider credentials (PAYMENTS_SECRET); nil = providers that need credentials can't be set up.
	Sealer *payments.Sealer
}

// DevIntegrations are safe for development and tests: messages are only logged, e-invoices and card payments go to
// sandboxes.
func DevIntegrations() Integrations {
	l := &messaging.Log{}
	sealer, _ := payments.NewSealer("development-only-payments-secret")
	return Integrations{
		Messaging: map[string]messaging.Provider{"whatsapp": l, "sms": l},
		EInvoice:  map[string]einvoice.Provider{"sandbox": einvoice.Sandbox{}},
		Terminals: map[string]payments.Terminal{"sandbox": &payments.Sandbox{}},
		UPIQR:     map[string]payments.QR{"sandbox": &payments.SandboxQR{}},
		Sealer:    sealer,
	}
}

// SetIntegrations replaces the providers (call once at start-up).
func (s *Service) SetIntegrations(in Integrations) {
	slog.Info("integrations", "channels", keys(in.Messaging), "einvoice", keys(in.EInvoice), "terminals", keys(in.Terminals),
		"upiQr", keys(in.UPIQR))
	for name, q := range in.UPIQR {
		if len(q.Fields()) > 0 && hasAccountFields(in.Terminals[name]) {
			slog.Error("integrations: a UPI QR provider and a card terminal provider share a name and would share credentials", "name", name)
		}
	}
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
	UPIVPA   string `json:"upiVpa"`   // UPI ID for dynamic QR codes, e.g. kochimart@okaxis
	UPIPayee string `json:"upiPayee"` // name shown in the payer's app; default the business name
	// Who says a UPI QR payment arrived: "" = the cashier (QR from UPIVPA), else a provider of Integrations.UPIQR,
	// which makes the QR code and confirms the payment (UPIVPA isn't used then).
	UPIProvider string `json:"upiProvider"`
	// The older one-terminal form (provider + device ID); still accepted, read as one entry of Terminals.
	Terminal   string `json:"terminal,omitempty"`
	TerminalID string `json:"terminalId,omitempty"`
	// Card machines, each at one store (or any) and picked per counter at the till.
	Terminals []CardTerminal `json:"terminals"`
	// Write only: the business's account at each provider, provider → field → value. A blank field keeps the saved
	// value; null removes the provider's credentials. Saved sealed, never sent back.
	Credentials map[string]map[string]string `json:"credentials,omitempty"`
	// Read only: providers with saved credentials.
	Connected []string `json:"connected"`
}

// CardTerminal is one card machine. Device holds the provider's device fields (Pine Labs store and client ID,
// Razorpay POS device serial).
type CardTerminal struct {
	ID       string            `json:"id"` // ours; the till remembers it per counter
	Name     string            `json:"name"`
	Provider string            `json:"provider"`
	StoreID  string            `json:"storeId"` // "" = any store
	Device   map[string]string `json:"device"`
}

// storedPayments is the payments section as saved: the settings plus each provider's sealed credentials.
type storedPayments struct {
	PaymentSettings
	Sealed map[string][]byte `json:"sealed,omitempty"`
}

// legacyTerminal turns the older one-terminal form into a Terminals entry.
func (p *PaymentSettings) legacyTerminal() {
	if p.Terminal != "" && len(p.Terminals) == 0 {
		p.Terminals = []CardTerminal{{ID: "default", Name: "Card terminal", Provider: p.Terminal, Device: map[string]string{}}}
	}
	p.Terminal, p.TerminalID = "", ""
	if p.Terminals == nil {
		p.Terminals = []CardTerminal{}
	}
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
		// What each terminal provider asks for (account fields once per business, device fields per terminal).
		TerminalFields map[string][]payments.Field `json:"terminalFields"`
		// UPI QR providers that confirm payments, and the account fields each asks for.
		UPIProviders      []string                    `json:"upiProviders"`
		UPIProviderFields map[string][]payments.Field `json:"upiProviderFields"`
		LedgerRoles       []string                    `json:"ledgerRoles"`
		EInvoiceKind      string                      `json:"einvoiceKind"` // what e-invoicing means in the business's country, "" = none built in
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
	}{{l, &g.Loyalty}, {m, &g.Messaging}, {e, &g.EInvoice}, {a, &g.Accounting}} {
		if err := json.Unmarshal(x.raw, x.v); err != nil {
			return g, err
		}
	}
	if g.Accounting.Ledgers == nil {
		g.Accounting.Ledgers = accounting.Ledgers{}
	}
	var sp storedPayments
	if err := json.Unmarshal(p, &sp); err != nil {
		return g, err
	}
	g.Payments = sp.PaymentSettings
	g.Payments.legacyTerminal()
	g.Payments.Credentials = nil
	g.Payments.Connected = keys(sp.Sealed)
	g.Available.TerminalFields = map[string][]payments.Field{}
	for name, t := range s.integ.Terminals {
		f := t.Fields()
		if f == nil {
			f = []payments.Field{}
		}
		g.Available.TerminalFields[name] = f
	}
	g.Available.UPIProviderFields = map[string][]payments.Field{}
	for name, q := range s.integ.UPIQR {
		f := q.Fields()
		if f == nil {
			f = []payments.Field{}
		}
		g.Available.UPIProviderFields[name] = f
	}
	g.Available.UPIProviders = keys(s.integ.UPIQR)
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
			v, err = s.cleanPayments(ctx, businessID, &p)
		}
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

var terminalIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,40}$`)

// cleanPayments checks the payments section and returns it as saved, with the credentials merged and sealed.
func (s *Service) cleanPayments(ctx context.Context, businessID string, p *PaymentSettings) (storedPayments, error) {
	p.UPIVPA = strings.TrimSpace(p.UPIVPA)
	p.UPIPayee = strings.TrimSpace(p.UPIPayee)
	if p.UPIVPA != "" && !payments.ValidVPA(p.UPIVPA) {
		return storedPayments{}, apperr.Invalidf("upiVpa", "a UPI ID looks like name@bank")
	}
	if utf8.RuneCountInString(p.UPIPayee) > 60 {
		return storedPayments{}, apperr.Invalidf("upiPayee", "too long")
	}
	if p.UPIProvider != "" && s.integ.UPIQR[p.UPIProvider] == nil {
		return storedPayments{}, apperr.Invalidf("upiProvider", "not offered by this server")
	}
	if p.Terminal != "" && s.integ.Terminals[p.Terminal] == nil {
		return storedPayments{}, apperr.Invalidf("terminal", "not offered by this server")
	}
	p.legacyTerminal()
	if err := s.cleanTerminals(ctx, businessID, p.Terminals); err != nil {
		return storedPayments{}, err
	}

	var raw []byte
	if err := s.pool.QueryRow(ctx, `SELECT COALESCE((SELECT payments FROM business_settings WHERE business_id = $1), '{}')`, businessID).
		Scan(&raw); err != nil {
		return storedPayments{}, err
	}
	var old storedPayments
	if err := json.Unmarshal(raw, &old); err != nil {
		return storedPayments{}, err
	}
	sealed := old.Sealed
	if sealed == nil {
		sealed = map[string][]byte{}
	}
	for provider, in := range p.Credentials {
		if in == nil {
			delete(sealed, provider)
			continue
		}
		fields, ok := s.accountFields(provider)
		if !ok {
			return storedPayments{}, apperr.Invalidf("credentials", provider+" is not offered by this server")
		}
		if s.integ.Sealer == nil {
			return storedPayments{}, apperr.Invalidf("credentials", "this server can't store provider credentials (PAYMENTS_SECRET)")
		}
		creds, err := s.integ.Sealer.Open(sealed[provider])
		if err != nil {
			creds = map[string]string{} // unreadable (secret changed): start again
		}
		for _, f := range fields {
			if v := strings.TrimSpace(in[f.Name]); v != "" {
				if len(v) > 500 {
					return storedPayments{}, apperr.Invalidf("credentials."+provider+"."+f.Name, "too long")
				}
				creds[f.Name] = v
			}
			if creds[f.Name] == "" {
				return storedPayments{}, apperr.Invalidf("credentials."+provider+"."+f.Name, f.Label+" is required")
			}
		}
		if sealed[provider], err = s.integ.Sealer.Seal(creds); err != nil {
			return storedPayments{}, err
		}
	}
	for _, ct := range p.Terminals {
		if t := s.integ.Terminals[ct.Provider]; hasAccountFields(t) && sealed[ct.Provider] == nil {
			return storedPayments{}, apperr.Invalidf("credentials."+ct.Provider, "enter the business's "+ct.Provider+" account first")
		}
	}
	if q := s.integ.UPIQR[p.UPIProvider]; q != nil && len(q.Fields()) > 0 && sealed[p.UPIProvider] == nil {
		return storedPayments{}, apperr.Invalidf("credentials."+p.UPIProvider, "enter the business's "+p.UPIProvider+" account first")
	}
	p.Credentials, p.Connected = nil, nil
	return storedPayments{PaymentSettings: *p, Sealed: sealed}, nil
}

// accountFields are the credentials a provider (a card terminal's or a UPI QR one) asks of a business; ok is false
// when the server doesn't offer it.
func (s *Service) accountFields(provider string) (fields []payments.Field, ok bool) {
	if t := s.integ.Terminals[provider]; t != nil {
		ok = true
		for _, f := range t.Fields() {
			if !f.Device {
				fields = append(fields, f)
			}
		}
	}
	if q := s.integ.UPIQR[provider]; q != nil {
		ok = true
		if len(fields) == 0 {
			fields = q.Fields()
		}
	}
	return fields, ok
}

func hasAccountFields(t payments.Terminal) bool {
	if t == nil {
		return false
	}
	for _, f := range t.Fields() {
		if !f.Device {
			return true
		}
	}
	return false
}

func (s *Service) cleanTerminals(ctx context.Context, businessID string, list []CardTerminal) error {
	if len(list) > 100 {
		return apperr.Invalidf("terminals", "at most 100")
	}
	seen := map[string]bool{}
	var storeIDs []string
	for i := range list {
		ct := &list[i]
		ct.ID, ct.Name, ct.StoreID = strings.TrimSpace(ct.ID), strings.TrimSpace(ct.Name), strings.TrimSpace(ct.StoreID)
		if ct.ID == "" {
			b := make([]byte, 4)
			_, _ = rand.Read(b)
			ct.ID = "t" + hex.EncodeToString(b)
		}
		field := "terminals." + strconv.Itoa(i)
		switch {
		case !terminalIDRe.MatchString(ct.ID):
			return apperr.Invalidf(field+".id", "letters, digits, - and _ only")
		case seen[ct.ID]:
			return apperr.Invalidf(field+".id", "used twice")
		case ct.Name == "" || utf8.RuneCountInString(ct.Name) > 60:
			return apperr.Invalidf(field+".name", "1 to 60 characters")
		case ct.StoreID != "" && !apperr.IsUUID(ct.StoreID):
			return apperr.Invalidf(field+".storeId", "unknown store")
		}
		seen[ct.ID] = true
		if ct.StoreID != "" {
			storeIDs = append(storeIDs, ct.StoreID)
		}
		t := s.integ.Terminals[ct.Provider]
		if t == nil {
			return apperr.Invalidf(field+".provider", "not offered by this server")
		}
		dev := map[string]string{}
		for _, f := range t.Fields() {
			if !f.Device {
				continue
			}
			v := strings.TrimSpace(ct.Device[f.Name])
			if v == "" || len(v) > 100 {
				return apperr.Invalidf(field+".device."+f.Name, f.Label+" is required")
			}
			dev[f.Name] = v
		}
		ct.Device = dev
	}
	if len(storeIDs) > 0 {
		var n int
		if err := s.pool.QueryRow(ctx, `SELECT count(DISTINCT id) FROM stores WHERE business_id = $1 AND id = ANY($2::uuid[])`,
			businessID, storeIDs).Scan(&n); err != nil {
			return err
		}
		if n != len(slices.Compact(slices.Sorted(slices.Values(storeIDs)))) {
			return apperr.Invalidf("terminals", "a terminal is at a store of another business")
		}
	}
	return nil
}

// Growth is the module-facing read of a business's growth settings (no permission check; inside a transaction
// pass the tx): e.g. Loyalty.Enabled to offer "Pay with points", Payments.UPIVPA for the QR button.
func (s *Service) Growth(ctx context.Context, q module.Querier, businessID string) (GrowthSettings, error) {
	return s.growth(ctx, q, businessID)
}
