package business

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business/messaging"
	units "github.com/muhsinmoosa/pos/api/internal/business/minor"
)

// Messages to customers by WhatsApp or SMS: bills (SendReceipt, which modules call after a sale) and dues
// reminders. Only customers who opted in get them, unless the cashier sends one at the customer's request. Every
// attempt is logged in message_log.

// Template keys the apps offer; bodies use {{placeholders}}.
var defaultTemplates = map[string]string{
	"receipt":       "Hi {{name}}, thank you for visiting {{store}}. Bill {{no}}: {{total}}. {{link}}",
	"dues_reminder": "Hi {{name}}, your balance with {{business}} is {{balance}}. Please settle it on your next visit. Thank you!",
}

type MessageTemplate struct {
	Key              string `json:"key"`
	Channel          string `json:"channel"`
	Body             string `json:"body"`
	ProviderTemplate string `json:"providerTemplate"` // approved WhatsApp template name; its parameters follow the {{placeholders}} in order
	Language         string `json:"language"`
	Custom           bool   `json:"custom"` // false = the built-in text
}

// MessageTemplates lists every key × channel, with the business's own text where it has one.
func (s *Service) MessageTemplates(ctx context.Context, userID, businessID string) ([]MessageTemplate, error) {
	if err := s.canSee(ctx, userID, businessID); err != nil {
		return nil, err
	}
	out := []MessageTemplate{}
	for _, key := range []string{"receipt", "dues_reminder"} {
		for _, ch := range []string{"whatsapp", "sms"} {
			t, err := s.template(ctx, businessID, key, ch)
			if err != nil {
				return nil, err
			}
			out = append(out, t)
		}
	}
	return out, nil
}

func (s *Service) template(ctx context.Context, businessID, key, channel string) (MessageTemplate, error) {
	t := MessageTemplate{Key: key, Channel: channel, Body: defaultTemplates[key], Language: "en"}
	err := s.pool.QueryRow(ctx, `SELECT body, provider_template, language FROM message_templates WHERE business_id = $1 AND key = $2 AND channel = $3`,
		businessID, key, channel).Scan(&t.Body, &t.ProviderTemplate, &t.Language)
	if errors.Is(err, pgx.ErrNoRows) {
		return t, nil
	}
	t.Custom = err == nil
	return t, err
}

type TemplateInput struct {
	Body             string `json:"body"`
	ProviderTemplate string `json:"providerTemplate"`
	Language         string `json:"language"`
}

// SaveMessageTemplate sets a business's text for a key and channel; an empty body goes back to the built-in one.
func (s *Service) SaveMessageTemplate(ctx context.Context, userID, businessID, key, channel string, in TemplateInput) (MessageTemplate, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageBusiness, businessID); err != nil {
		return MessageTemplate{}, err
	}
	if _, ok := defaultTemplates[key]; !ok || (channel != "whatsapp" && channel != "sms") {
		return MessageTemplate{}, apperr.ErrNotFound
	}
	in.Body = strings.TrimSpace(in.Body)
	in.ProviderTemplate = strings.TrimSpace(in.ProviderTemplate)
	in.Language = strings.TrimSpace(in.Language)
	if in.Language == "" {
		in.Language = "en"
	}
	if utf8.RuneCountInString(in.Body) > 1000 || len(in.ProviderTemplate) > 100 || len(in.Language) > 10 {
		return MessageTemplate{}, apperr.Invalidf("body", "too long")
	}
	var err error
	if in.Body == "" {
		_, err = s.pool.Exec(ctx, `DELETE FROM message_templates WHERE business_id = $1 AND key = $2 AND channel = $3`, businessID, key, channel)
	} else {
		_, err = s.pool.Exec(ctx, `INSERT INTO message_templates (business_id, key, channel, body, provider_template, language) VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (business_id, key, channel) DO UPDATE SET body = $4, provider_template = $5, language = $6, updated_at = now()`,
			businessID, key, channel, in.Body, in.ProviderTemplate, in.Language)
	}
	if err != nil {
		return MessageTemplate{}, err
	}
	return s.template(ctx, businessID, key, channel)
}

type MessageRecord struct {
	ID         int64     `json:"id"`
	StoreID    *string   `json:"storeId"`
	CustomerID *string   `json:"customerId"`
	Channel    string    `json:"channel"`
	Provider   string    `json:"provider"`
	Recipient  string    `json:"recipient"`
	Template   string    `json:"template"`
	Body       string    `json:"body"`
	Status     string    `json:"status"` // sent, failed, skipped
	Error      string    `json:"error"`
	ProviderID string    `json:"providerId"`
	RefModule  string    `json:"refModule"`
	RefID      string    `json:"refId"`
	CreatedAt  time.Time `json:"createdAt"`
}

// outgoing is one message to send and log.
type outgoing struct {
	businessID, storeID, customerID, userID string
	phone, key, refModule, refID            string
	vars                                    map[string]string
	force                                   bool // the customer asked at the counter: no opt-in needed
	// Offers (campaigns): the consent asked for is marketing_opt_in, and the text is the campaign's own.
	marketing bool
	body      *MessageTemplate
}

// send renders the template, checks settings and consent, sends through the channel's provider and logs it.
func (s *Service) send(ctx context.Context, o outgoing) (MessageRecord, error) {
	g, err := s.growth(ctx, s.pool, o.businessID)
	if err != nil {
		return MessageRecord{}, err
	}
	st, err := s.Settings(ctx, s.pool, o.businessID)
	if err != nil {
		return MessageRecord{}, err
	}
	channel := g.Messaging.Channel
	rec := MessageRecord{Channel: channel, Template: o.key, RefModule: o.refModule, RefID: o.refID}
	skip := ""
	phone := o.phone
	if o.customerID != "" {
		c, err := s.customer(ctx, s.pool, o.businessID, o.customerID)
		if err != nil {
			return rec, apperr.Invalidf("customerId", "unknown customer")
		}
		if phone == "" {
			phone = c.Phone
		}
		if o.vars["name"] == "" {
			o.vars["name"] = c.Name
		}
		switch {
		case o.marketing && !c.MarketingOptIn:
			skip = "the customer has not agreed to offers"
		case !o.marketing && !c.MessageOptIn && !o.force:
			skip = "the customer has not agreed to messages"
		}
	}
	rec.Recipient = messaging.Phone(phone, st.Country)
	var t MessageTemplate
	if o.body != nil {
		t = *o.body
	} else if t, err = s.template(ctx, o.businessID, o.key, channel); err != nil {
		return rec, err
	}
	body, params := messaging.Render(t.Body, o.vars)
	rec.Body = body
	provider := s.integ.Messaging[channel]
	switch {
	case !g.Messaging.Enabled:
		skip = "messages are off for this business"
	case provider == nil:
		skip = "this server can't send " + channel
	case rec.Recipient == "" && skip == "":
		skip = "no phone number"
	}
	if skip != "" {
		rec.Status, rec.Error = "skipped", skip
	} else {
		rec.Provider = channel
		sendCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
		id, err := provider.Send(sendCtx, messaging.Message{Channel: channel, To: rec.Recipient, Body: body, Template: t.ProviderTemplate,
			Language: t.Language, Params: params})
		cancel()
		if err != nil {
			rec.Status, rec.Error = "failed", truncateText(err.Error(), 300)
		} else {
			rec.Status, rec.ProviderID = "sent", id
		}
	}
	err = s.pool.QueryRow(ctx, `INSERT INTO message_log (business_id, store_id, customer_id, channel, provider, recipient, template, body, status,
		error, provider_id, ref_module, ref_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
		RETURNING id, store_id, customer_id, created_at`, o.businessID, nullable(o.storeID), nullable(o.customerID), channel, rec.Provider,
		rec.Recipient, o.key, body, rec.Status, rec.Error, rec.ProviderID, o.refModule, o.refID, nullable(o.userID)).
		Scan(&rec.ID, &rec.StoreID, &rec.CustomerID, &rec.CreatedAt)
	return rec, err
}

func truncateText(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

// ReceiptMessage is a bill to send. Modules call SendReceipt after the sale's transaction commits (it calls out
// to the provider), with Auto set; the till's "Send bill" button calls it without Auto.
type ReceiptMessage struct {
	StoreID    string `json:"storeId"`
	UserID     string `json:"-"`
	CustomerID string `json:"customerId"` // the bill's customer; or Phone for a walk-in who asked
	Phone      string `json:"phone"`
	RefModule  string `json:"refModule"`
	RefID      string `json:"refId"`
	RefNo      string `json:"refNo"`
	Total      int64  `json:"total"`
	Link       string `json:"link"` // where the full bill can be seen (a hosted receipt page), optional
	// Auto: sent because of the business's "send every bill" setting; skipped (and not logged) when that is off.
	Auto bool `json:"-"`
	// Requested: the customer asked for it at the counter (no opt-in needed). Ignored when Auto.
	Requested bool `json:"requested"`
}

// SendReceipt sends a bill by the business's channel (template "receipt"). It returns the log record; a provider
// failure is a "failed" record, not an error. Auto bills to customers who didn't opt in are not sent.
func (s *Service) SendReceipt(ctx context.Context, m ReceiptMessage) (MessageRecord, error) {
	businessID, err := s.StoreBusiness(ctx, m.StoreID)
	if err != nil {
		return MessageRecord{}, err
	}
	if m.Auto {
		g, err := s.growth(ctx, s.pool, businessID)
		if err != nil {
			return MessageRecord{}, err
		}
		if !g.Messaging.Enabled || !g.Messaging.AutoReceipt || m.CustomerID == "" {
			return MessageRecord{Status: "skipped", Error: "automatic bills are off"}, nil
		}
		m.Requested = false
	}
	if m.CustomerID == "" && m.Phone == "" {
		return MessageRecord{}, apperr.Invalidf("phone", "a customer or a phone number is needed")
	}
	seller, err := s.Seller(ctx, s.pool, m.StoreID)
	if err != nil {
		return MessageRecord{}, err
	}
	return s.send(ctx, outgoing{businessID: businessID, storeID: m.StoreID, customerID: m.CustomerID, userID: m.UserID, phone: m.Phone,
		key: "receipt", refModule: m.RefModule, refID: m.RefID, force: m.Requested && !m.Auto,
		vars: map[string]string{"name": "", "store": seller.StoreName, "business": seller.Name, "no": m.RefNo,
			"total": units.Format(m.Total, seller.Currency) + " " + seller.Currency, "link": m.Link}})
}

// SendReceiptHTTP is the till's "Send bill" (anyone serving at the store).
func (s *Service) SendReceiptHTTP(ctx context.Context, userID, storeID string, m ReceiptMessage) (MessageRecord, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, storeID); err != nil {
		return MessageRecord{}, err
	}
	m.StoreID, m.UserID, m.Auto = storeID, userID, false
	if m.CustomerID != "" && !apperr.IsUUID(m.CustomerID) {
		return MessageRecord{}, apperr.Invalidf("customerId", "unknown customer")
	}
	return s.SendReceipt(ctx, m)
}

// SendDuesReminder messages a customer what they owe (owners/admins).
func (s *Service) SendDuesReminder(ctx context.Context, userID, businessID, customerID string) (MessageRecord, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageCustomers, businessID); err != nil {
		return MessageRecord{}, err
	}
	c, err := s.customer(ctx, s.pool, businessID, customerID)
	if err != nil {
		return MessageRecord{}, err
	}
	if c.Balance <= 0 {
		return MessageRecord{}, apperr.Invalidf("balance", "this customer owes nothing")
	}
	b, err := s.get(ctx, userID, businessID)
	if err != nil {
		return MessageRecord{}, err
	}
	return s.send(ctx, outgoing{businessID: businessID, customerID: customerID, userID: userID, key: "dues_reminder", refModule: "core",
		refID: customerID, vars: map[string]string{"name": c.Name, "business": b.Name,
			"balance": units.Format(c.Balance, b.Currency) + " " + b.Currency}})
}

// Messages is the message log, newest first.
func (s *Service) Messages(ctx context.Context, userID, businessID, status string, limit, offset int) ([]MessageRecord, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageCustomers, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, store_id, customer_id, channel, provider, recipient, template, body, status, error, provider_id,
		ref_module, ref_id, created_at FROM message_log WHERE business_id = $1 AND ($2 = '' OR status = $2)
		ORDER BY id DESC LIMIT $3 OFFSET $4`, businessID, status, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []MessageRecord{}
	for rows.Next() {
		var r MessageRecord
		if err := rows.Scan(&r.ID, &r.StoreID, &r.CustomerID, &r.Channel, &r.Provider, &r.Recipient, &r.Template, &r.Body, &r.Status,
			&r.Error, &r.ProviderID, &r.RefModule, &r.RefID, &r.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
