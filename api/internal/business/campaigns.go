package business

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business/messaging"
	units "github.com/muhsinmoosa/pos/api/internal/business/minor"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Offers by WhatsApp/SMS. A campaign is one text (with {{placeholders}}) sent to a segment of the customers who
// agreed to offers (marketing_opt_in), optionally with a gift voucher for each. The recipients are chosen when the
// campaign is created; RunCampaigns then sends a few at a time in the background through the business's channel,
// logging every message in message_log like bills and reminders. The app's client ID makes creating it idempotent.

// Segment filters the opted-in customers; every filter that is set must match.
type Segment struct {
	InactiveDays  int   `json:"inactiveDays"`  // no bill in the last N days (0: any)
	MinSpend      int64 `json:"minSpend"`      // spent at least this, net of returns, in the last SinceDays
	MinVisits     int   `json:"minVisits"`     // at least this many bills in the last SinceDays
	SinceDays     int   `json:"sinceDays"`     // window for MinSpend and MinVisits (default 365)
	BirthdayMonth bool  `json:"birthdayMonth"` // their birthday is this month
	MinPoints     int64 `json:"minPoints"`     // at least this many loyalty points (1 = has points)
	ExcludeDues   bool  `json:"excludeDues"`   // leave out customers who owe money
}

func (g *Segment) clean() error {
	if g.InactiveDays < 0 || g.InactiveDays > 400 {
		return apperr.Invalidf("segment.inactiveDays", "0 to 400 days")
	}
	if g.SinceDays < 0 || g.SinceDays > 400 {
		return apperr.Invalidf("segment.sinceDays", "0 to 400 days")
	}
	if g.MinSpend < 0 || g.MinVisits < 0 || g.MinPoints < 0 {
		return apperr.Invalidf("segment", "can't be negative")
	}
	if g.SinceDays == 0 && (g.MinSpend > 0 || g.MinVisits > 0) {
		g.SinceDays = 365
	}
	return nil
}

type CampaignInput struct {
	ClientID         string  `json:"clientId"`
	Name             string  `json:"name"`
	Body             string  `json:"body"`
	ProviderTemplate string  `json:"providerTemplate"`
	Language         string  `json:"language"`
	Segment          Segment `json:"segment"`
	VoucherAmount    int64   `json:"voucherAmount"` // > 0: a gift voucher of this value for each recipient ({{voucher}})
	VoucherDays      int     `json:"voucherDays"`   // its validity, 0 = no expiry
}

func (in *CampaignInput) clean(forPreview bool) error {
	in.Body = strings.TrimSpace(in.Body)
	in.ProviderTemplate = strings.TrimSpace(in.ProviderTemplate)
	in.Language = strings.TrimSpace(in.Language)
	if in.Language == "" {
		in.Language = "en"
	}
	if !forPreview {
		if !apperr.IsUUID(in.ClientID) {
			return apperr.Invalidf("clientId", "must be a UUID")
		}
		var err error
		if in.Name, err = cleanName("name", in.Name, 120); err != nil {
			return err
		}
		if in.Body == "" {
			return apperr.Invalidf("body", "required")
		}
	}
	if utf8.RuneCountInString(in.Body) > 1000 || len(in.ProviderTemplate) > 100 || len(in.Language) > 10 {
		return apperr.Invalidf("body", "too long")
	}
	if in.VoucherAmount < 0 {
		return apperr.Invalidf("voucherAmount", "can't be negative")
	}
	if in.VoucherDays < 0 || in.VoucherDays > 3650 {
		return apperr.Invalidf("voucherDays", "0 (no expiry) to 3650")
	}
	return in.Segment.clean()
}

type Campaign struct {
	ID               string     `json:"id"`
	ClientID         string     `json:"clientId"`
	Name             string     `json:"name"`
	Body             string     `json:"body"`
	ProviderTemplate string     `json:"providerTemplate"`
	Language         string     `json:"language"`
	Segment          Segment    `json:"segment"`
	VoucherAmount    int64      `json:"voucherAmount"`
	VoucherDays      int        `json:"voucherDays"`
	Status           string     `json:"status"` // sending | done | cancelled
	Recipients       int        `json:"recipients"`
	Sent             int        `json:"sent"`
	Failed           int        `json:"failed"`
	Skipped          int        `json:"skipped"`
	CreatedBy        *string    `json:"createdBy"`
	CreatedAt        time.Time  `json:"createdAt"`
	FinishedAt       *time.Time `json:"finishedAt"`
}

const campaignCols = `id, client_id, name, body, provider_template, language, segment, voucher_amount, voucher_days, status, recipients,
	sent, failed, skipped, created_by, created_at, finished_at`

func scanCampaign(row pgx.Row) (Campaign, error) {
	var c Campaign
	err := row.Scan(&c.ID, &c.ClientID, &c.Name, &c.Body, &c.ProviderTemplate, &c.Language, &c.Segment, &c.VoucherAmount, &c.VoucherDays,
		&c.Status, &c.Recipients, &c.Sent, &c.Failed, &c.Skipped, &c.CreatedBy, &c.CreatedAt, &c.FinishedAt)
	return c, err
}

type segmentCustomer struct {
	ID, Name string
	Points   int64
}

// segmentCustomers lists the opted-in customers with a phone number that match the segment. Visits and spend
// come from the modules' documents (the core reports' source), over the segment's window only.
func (s *Service) segmentCustomers(ctx context.Context, businessID string, g Segment) ([]segmentCustomer, error) {
	month := 0
	if g.BirthdayMonth {
		month = int(time.Now().In(s.businessLocation(ctx, businessID, "")).Month())
	}
	rows, err := s.pool.Query(ctx, `SELECT id, name, points FROM customers WHERE business_id = $1 AND NOT archived AND marketing_opt_in
		AND phone <> '' AND points >= $2 AND (NOT $3 OR balance <= 0) AND ($4 = 0 OR extract(month FROM birthday) = $4)
		ORDER BY lower(name), id`, businessID, g.MinPoints, g.ExcludeDues, month)
	if err != nil {
		return nil, err
	}
	var all []segmentCustomer
	for rows.Next() {
		var c segmentCustomer
		if err := rows.Scan(&c.ID, &c.Name, &c.Points); err != nil {
			rows.Close()
			return nil, err
		}
		all = append(all, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	now := time.Now()
	var recent map[string]bool
	if g.InactiveDays > 0 {
		docs, err := s.moduleDocuments(ctx, module.ReportFilter{BusinessID: businessID, From: now.AddDate(0, 0, -g.InactiveDays), To: now})
		if err != nil {
			return nil, err
		}
		recent = map[string]bool{}
		for _, d := range docs {
			if d.Kind == "invoice" && d.CustomerID != "" {
				recent[d.CustomerID] = true
			}
		}
	}
	type activity struct {
		visits int
		spend  int64
	}
	var act map[string]*activity
	if g.MinSpend > 0 || g.MinVisits > 0 {
		docs, err := s.moduleDocuments(ctx, module.ReportFilter{BusinessID: businessID, From: now.AddDate(0, 0, -g.SinceDays), To: now})
		if err != nil {
			return nil, err
		}
		act = map[string]*activity{}
		for _, d := range docs {
			if d.CustomerID == "" {
				continue
			}
			a := act[d.CustomerID]
			if a == nil {
				a = &activity{}
				act[d.CustomerID] = a
			}
			if d.Kind == "credit_note" {
				a.spend -= d.Total
			} else {
				a.visits++
				a.spend += d.Total
			}
		}
	}
	out := []segmentCustomer{}
	for _, c := range all {
		if recent != nil && recent[c.ID] {
			continue
		}
		if act != nil {
			a := act[c.ID]
			if a == nil || a.visits < g.MinVisits || a.spend < g.MinSpend {
				continue
			}
		}
		out = append(out, c)
	}
	return out, nil
}

// offerVars are the placeholders an offer can use: {{name}}, {{points}}, {{voucher}}, {{amount}}, {{business}}.
func offerVars(c segmentCustomer, business, voucher string, amount int64, currency string) map[string]string {
	v := map[string]string{"name": c.Name, "points": strconv.FormatInt(c.Points, 10), "business": business, "voucher": voucher}
	if amount > 0 {
		v["amount"] = units.Format(amount, currency) + " " + currency
	}
	return v
}

func (s *Service) businessName(ctx context.Context, q module.Querier, businessID string) (string, string, error) {
	var name, currency string
	err := q.QueryRow(ctx, `SELECT name, currency FROM businesses WHERE id = $1`, businessID).Scan(&name, &currency)
	return name, currency, err
}

type CampaignPreview struct {
	Count       int              `json:"count"`
	Channel     string           `json:"channel"`
	MessagingOn bool             `json:"messagingOn"` // false: messages are off, nothing would be sent
	Samples     []PreviewMessage `json:"samples"`     // the first few, rendered
}

type PreviewMessage struct {
	CustomerID string `json:"customerId"`
	Name       string `json:"name"`
	Body       string `json:"body"`
}

// PreviewCampaign counts who a campaign would reach and renders the first few messages (voucher codes are shown
// as a sample).
func (s *Service) PreviewCampaign(ctx context.Context, userID, businessID string, in CampaignInput) (CampaignPreview, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanSendOffers, businessID); err != nil {
		return CampaignPreview{}, err
	}
	if err := in.clean(true); err != nil {
		return CampaignPreview{}, err
	}
	list, err := s.segmentCustomers(ctx, businessID, in.Segment)
	if err != nil {
		return CampaignPreview{}, err
	}
	g, err := s.growth(ctx, s.pool, businessID)
	if err != nil {
		return CampaignPreview{}, err
	}
	name, currency, err := s.businessName(ctx, s.pool, businessID)
	if err != nil {
		return CampaignPreview{}, err
	}
	p := CampaignPreview{Count: len(list), Channel: g.Messaging.Channel, MessagingOn: g.Messaging.Enabled && s.integ.Messaging[g.Messaging.Channel] != nil,
		Samples: []PreviewMessage{}}
	sample := ""
	if in.VoucherAmount > 0 {
		sample = "ABCD-EFGH-JKLM"
	}
	for i, c := range list {
		if i == 3 {
			break
		}
		body, _ := messaging.Render(in.Body, offerVars(c, name, sample, in.VoucherAmount, currency))
		p.Samples = append(p.Samples, PreviewMessage{CustomerID: c.ID, Name: c.Name, Body: body})
	}
	return p, nil
}

// CreateCampaign chooses the recipients and queues the campaign; the background sender does the rest. Sending
// the same client ID again returns the campaign already made (created = false).
func (s *Service) CreateCampaign(ctx context.Context, userID, businessID string, in CampaignInput) (Campaign, bool, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanSendOffers, businessID); err != nil {
		return Campaign{}, false, err
	}
	if err := in.clean(false); err != nil {
		return Campaign{}, false, err
	}
	if c, err := scanCampaign(s.pool.QueryRow(ctx, `SELECT `+campaignCols+` FROM campaigns WHERE business_id = $1 AND client_id = $2`,
		businessID, in.ClientID)); err == nil {
		return c, false, nil
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return c, false, err
	}
	g, err := s.growth(ctx, s.pool, businessID)
	if err != nil {
		return Campaign{}, false, err
	}
	if !g.Messaging.Enabled || s.integ.Messaging[g.Messaging.Channel] == nil {
		return Campaign{}, false, &apperr.Conflict{Field: "messaging", Message: "turn on messages (WhatsApp or SMS) before sending offers"}
	}
	list, err := s.segmentCustomers(ctx, businessID, in.Segment)
	if err != nil {
		return Campaign{}, false, err
	}
	if len(list) == 0 {
		return Campaign{}, false, apperr.Invalidf("segment", "no customers who agreed to offers match")
	}
	ids := make([]string, len(list))
	for i, c := range list {
		ids[i] = c.ID
	}
	var c Campaign
	created := true
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		c, err = scanCampaign(tx.QueryRow(ctx, `INSERT INTO campaigns (business_id, client_id, name, body, provider_template, language, segment,
			voucher_amount, voucher_days, recipients, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
			ON CONFLICT (business_id, client_id) DO NOTHING RETURNING `+campaignCols, businessID, in.ClientID, in.Name, in.Body,
			in.ProviderTemplate, in.Language, in.Segment, in.VoucherAmount, in.VoucherDays, len(ids), userID))
		if errors.Is(err, pgx.ErrNoRows) { // a retry raced us
			created = false
			c, err = scanCampaign(tx.QueryRow(ctx, `SELECT `+campaignCols+` FROM campaigns WHERE business_id = $1 AND client_id = $2`,
				businessID, in.ClientID))
			return err
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO campaign_recipients (campaign_id, customer_id) SELECT $1, unnest($2::uuid[])`, c.ID, ids); err != nil {
			return err
		}
		if in.VoucherAmount > 0 { // vouchers given away: on the record like other giveaways
			return s.Audit(ctx, tx, AuditEntry{BusinessID: businessID, UserID: userID, Action: "core.campaign_vouchers", RefModule: "core",
				RefID: c.ID, Amount: in.VoucherAmount * int64(len(ids)), Detail: in.Name + ": " + strconv.Itoa(len(ids)) + " vouchers"})
		}
		return nil
	})
	return c, created, err
}

// Campaigns lists a business's campaigns, newest first.
func (s *Service) Campaigns(ctx context.Context, userID, businessID string, limit, offset int) ([]Campaign, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanSendOffers, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+campaignCols+` FROM campaigns WHERE business_id = $1 ORDER BY created_at DESC, id
		LIMIT $2 OFFSET $3`, businessID, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Campaign{}
	for rows.Next() {
		c, err := scanCampaign(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

type CampaignRecipient struct {
	CustomerID  string    `json:"customerId"`
	Name        string    `json:"name"`
	Status      string    `json:"status"` // pending, sent, failed, skipped, cancelled
	VoucherCode string    `json:"voucherCode"`
	Error       string    `json:"error"` // from the message log
	UpdatedAt   time.Time `json:"updatedAt"`
}

type CampaignDetail struct {
	Campaign
	Recipients []CampaignRecipient `json:"recipientList"`
}

// GetCampaign is one campaign with its recipients (the first 500).
func (s *Service) GetCampaign(ctx context.Context, userID, businessID, id string) (CampaignDetail, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanSendOffers, businessID); err != nil {
		return CampaignDetail{}, err
	}
	c, err := s.campaign(ctx, s.pool, businessID, id)
	if err != nil {
		return CampaignDetail{}, err
	}
	d := CampaignDetail{Campaign: c, Recipients: []CampaignRecipient{}}
	rows, err := s.pool.Query(ctx, `SELECT r.customer_id, cu.name, r.status, r.voucher_code, COALESCE(m.error, ''), r.updated_at
		FROM campaign_recipients r JOIN customers cu ON cu.id = r.customer_id LEFT JOIN message_log m ON m.id = r.message_id
		WHERE r.campaign_id = $1 ORDER BY lower(cu.name), r.customer_id LIMIT 500`, id)
	if err != nil {
		return d, err
	}
	defer rows.Close()
	for rows.Next() {
		var r CampaignRecipient
		if err := rows.Scan(&r.CustomerID, &r.Name, &r.Status, &r.VoucherCode, &r.Error, &r.UpdatedAt); err != nil {
			return d, err
		}
		d.Recipients = append(d.Recipients, r)
	}
	return d, rows.Err()
}

func (s *Service) campaign(ctx context.Context, q module.Querier, businessID, id string) (Campaign, error) {
	if !apperr.IsUUID(id) {
		return Campaign{}, apperr.ErrNotFound
	}
	c, err := scanCampaign(q.QueryRow(ctx, `SELECT `+campaignCols+` FROM campaigns WHERE id = $1 AND business_id = $2`, id, businessID))
	if errors.Is(err, pgx.ErrNoRows) {
		return c, apperr.ErrNotFound
	}
	return c, err
}

// CancelCampaign stops a campaign that is still sending; messages already sent stay sent.
func (s *Service) CancelCampaign(ctx context.Context, userID, businessID, id string) (Campaign, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanSendOffers, businessID); err != nil {
		return Campaign{}, err
	}
	var c Campaign
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		if c, err = s.campaign(ctx, tx, businessID, id); err != nil {
			return err
		}
		if c.Status != "sending" {
			return &apperr.Conflict{Field: "status", Message: "this campaign has finished"}
		}
		// A recipient being sent right now ('sending') still gets their message and is counted when it's done.
		if _, err := tx.Exec(ctx, `UPDATE campaign_recipients SET status = 'cancelled', updated_at = now()
			WHERE campaign_id = $1 AND status = 'pending'`, id); err != nil {
			return err
		}
		c, err = scanCampaign(tx.QueryRow(ctx, `UPDATE campaigns SET status = 'cancelled', finished_at = now() WHERE id = $1
			RETURNING `+campaignCols, id))
		return err
	})
	return c, err
}

// Background sending ------------------------------------------------------------------------------------------------

const (
	campaignTick  = 3 * time.Second
	campaignBatch = 20 // messages per tick across all businesses: about 400 a minute, kind to provider rate limits
)

// RunCampaigns sends queued offers until ctx ends (cmd/api starts it).
func (s *Service) RunCampaigns(ctx context.Context) {
	t := time.NewTicker(campaignTick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if _, err := s.ProcessCampaigns(ctx, campaignBatch); err != nil && ctx.Err() == nil {
				slog.Error("campaigns", "err", err)
			}
		}
	}
}

// ProcessCampaigns sends up to max pending campaign messages and finishes campaigns with none left. It returns
// how many recipients it handled. Several API instances can run it at once (rows are claimed with SKIP LOCKED).
func (s *Service) ProcessCampaigns(ctx context.Context, max int) (int, error) {
	if err := s.recoverCampaigns(ctx); err != nil {
		return 0, err
	}
	n := 0
	for n < max {
		ok, err := s.sendOne(ctx)
		if err != nil {
			return n, err
		}
		if !ok {
			break
		}
		n++
	}
	_, err := s.pool.Exec(ctx, `UPDATE campaigns c SET status = 'done', finished_at = now() WHERE status = 'sending'
		AND NOT EXISTS (SELECT 1 FROM campaign_recipients r WHERE r.campaign_id = c.id AND r.status IN ('pending', 'sending'))`)
	return n, err
}

// campaignStale is how long a recipient may stay 'sending' before the sender that claimed them is taken for dead
// (a send takes 20 seconds at most).
const campaignStale = 5 * time.Minute

// claimed is a recipient marked 'sending': what sendOne needs to send their message and settle it.
type claimed struct {
	c          Campaign
	businessID string
	customer   Customer
	business   string // its name, for the message
	currency   string
	createdBy  string
	code       string // their voucher, already issued
}

// sendOne sends one pending recipient's offer, at most once: the recipient is marked 'sending' and their voucher
// issued in one transaction, the message goes out, and a second transaction records how it went (a voucher whose
// message didn't go out is cancelled). A server that stops in between leaves the row 'sending' for
// recoverCampaigns, which never sends again.
func (s *Service) sendOne(ctx context.Context) (bool, error) {
	var cl *claimed
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var x claimed
		var customerID string
		err := tx.QueryRow(ctx, `SELECT c.id, c.business_id, c.name, c.body, c.provider_template, c.language, c.voucher_amount,
			c.voucher_days, c.created_by, r.customer_id FROM campaign_recipients r JOIN campaigns c ON c.id = r.campaign_id
			WHERE r.status = 'pending' AND c.status = 'sending' ORDER BY c.created_at, r.customer_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`).
			Scan(&x.c.ID, &x.businessID, &x.c.Name, &x.c.Body, &x.c.ProviderTemplate, &x.c.Language, &x.c.VoucherAmount, &x.c.VoucherDays,
				&x.c.CreatedBy, &customerID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if x.customer, err = s.customer(ctx, tx, x.businessID, customerID); err != nil {
			return err
		}
		g, err := s.growth(ctx, tx, x.businessID)
		if err != nil {
			return err
		}
		if x.business, x.currency, err = s.businessName(ctx, tx, x.businessID); err != nil {
			return err
		}
		if x.c.CreatedBy != nil {
			x.createdBy = *x.c.CreatedBy
		}
		// Still reachable? (They may have opted out or been archived since the campaign was made.)
		cu := x.customer
		reachable := cu.MarketingOptIn && !cu.Archived && cu.Phone != "" && g.Messaging.Enabled && s.integ.Messaging[g.Messaging.Channel] != nil
		if reachable && x.c.VoucherAmount > 0 {
			v, err := s.issue(ctx, tx, x.businessID, issueRow{kind: "gift", customerID: customerID, amount: x.c.VoucherAmount,
				validDays: x.c.VoucherDays, note: truncateText("Offer: "+x.c.Name, 200),
				use: VoucherUse{UserID: x.createdBy, RefModule: "core", RefID: x.c.ID}})
			if err != nil {
				return err
			}
			x.code = v.Code
		}
		cl = &x
		_, err = tx.Exec(ctx, `UPDATE campaign_recipients SET status = 'sending', voucher_code = $3, updated_at = now()
			WHERE campaign_id = $1 AND customer_id = $2`, x.c.ID, customerID, x.code)
		return err
	})
	if err != nil || cl == nil {
		return false, err
	}
	status, msgID := "skipped", (*int64)(nil)
	if !cl.customer.Archived { // archived: no message, no log, the customer is gone
		cu := cl.customer
		rec, err := s.send(ctx, outgoing{businessID: cl.businessID, customerID: cu.ID, userID: cl.createdBy, key: "offer", refModule: "core",
			refID: cl.c.ID, marketing: true, body: &MessageTemplate{Body: cl.c.Body, ProviderTemplate: cl.c.ProviderTemplate, Language: cl.c.Language},
			vars: offerVars(segmentCustomer{ID: cu.ID, Name: cu.Name, Points: cu.Points}, cl.business, cl.code, cl.c.VoucherAmount, cl.currency)})
		if err != nil {
			return true, err // the row stays 'sending': recoverCampaigns settles it
		}
		status, msgID = rec.Status, &rec.ID
	}
	return true, pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		return s.settleRecipient(ctx, tx, cl.businessID, cl.c.ID, cl.customer.ID, cl.createdBy, status, msgID)
	})
}

// settleRecipient records how a 'sending' recipient's message went and counts it on the campaign. Their voucher is
// cancelled unless the message went out.
func (s *Service) settleRecipient(ctx context.Context, tx pgx.Tx, businessID, campaignID, customerID, userID, status string, msgID *int64) error {
	var code string
	err := tx.QueryRow(ctx, `SELECT voucher_code FROM campaign_recipients WHERE campaign_id = $1 AND customer_id = $2 AND status = 'sending'
		FOR UPDATE`, campaignID, customerID).Scan(&code)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // settled by another instance
	}
	if err != nil {
		return err
	}
	if code != "" && status != "sent" {
		v, err := s.lockVoucher(ctx, tx, businessID, code)
		if err != nil {
			return err
		}
		if v.Balance > 0 {
			if v, err = s.voucherEntry(ctx, tx, v, "void", -v.Balance, VoucherUse{UserID: userID, RefModule: "core", RefID: campaignID}); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE vouchers SET voided = true WHERE id = $1`, v.ID); err != nil {
			return err
		}
		code = ""
	}
	if _, err := tx.Exec(ctx, `UPDATE campaign_recipients SET status = $3, voucher_code = $4, message_id = $5, updated_at = now()
		WHERE campaign_id = $1 AND customer_id = $2`, campaignID, customerID, status, code, msgID); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE campaigns SET sent = sent + ($2 = 'sent')::int, failed = failed + ($2 = 'failed')::int,
		skipped = skipped + ($2 = 'skipped')::int WHERE id = $1`, campaignID, status)
	return err
}

// recoverCampaigns settles recipients left 'sending' by a server that stopped mid-send. When the message log has
// their message, that says how it went. When it doesn't, the message may or may not have gone out: they are marked
// failed and keep their voucher (the offer they may be holding stays good), and nothing is sent again.
func (s *Service) recoverCampaigns(ctx context.Context) error {
	for {
		found := false
		err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			var campaignID, businessID, customerID string
			var createdBy *string
			err := tx.QueryRow(ctx, `SELECT c.id, c.business_id, c.created_by, r.customer_id FROM campaign_recipients r
				JOIN campaigns c ON c.id = r.campaign_id WHERE r.status = 'sending' AND r.updated_at < now() - make_interval(secs => $1)
				LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, campaignStale.Seconds()).Scan(&campaignID, &businessID, &createdBy, &customerID)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			if err != nil {
				return err
			}
			found = true
			userID := ""
			if createdBy != nil {
				userID = *createdBy
			}
			var msgID int64
			var status string
			err = tx.QueryRow(ctx, `SELECT id, status FROM message_log WHERE business_id = $1 AND customer_id = $2 AND template = 'offer'
				AND ref_module = 'core' AND ref_id = $3 ORDER BY id DESC LIMIT 1`, businessID, customerID, campaignID).Scan(&msgID, &status)
			switch {
			case errors.Is(err, pgx.ErrNoRows):
				slog.Warn("campaign send interrupted: not sent again", "campaign", campaignID, "customer", customerID)
				if _, err := tx.Exec(ctx, `UPDATE campaign_recipients SET status = 'failed', updated_at = now()
					WHERE campaign_id = $1 AND customer_id = $2`, campaignID, customerID); err != nil {
					return err
				}
				_, err = tx.Exec(ctx, `UPDATE campaigns SET failed = failed + 1 WHERE id = $1`, campaignID)
				return err
			case err != nil:
				return err
			}
			return s.settleRecipient(ctx, tx, businessID, campaignID, customerID, userID, status, &msgID)
		})
		if err != nil || !found {
			return err
		}
	}
}
