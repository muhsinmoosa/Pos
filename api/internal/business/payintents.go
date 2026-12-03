package business

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business/payments"
)

// Payment intents: money taken by dynamic UPI QR or on a card terminal. The till starts one for the amount due,
// shows the QR (Link) or waits for the terminal, and once it has succeeded sends the module's payment with the
// intent's ID; the module calls UsePaymentIntent in its transaction so one intent pays only once.
//
// A UPI QR payment is confirmed by the cashier when it shows on the business's UPI app, or, when the business chose
// a UPI provider (settings: upiProvider), by that provider: it makes the QR code and is polled for the result, like
// a card terminal's provider.

type PaymentIntent struct {
	ID        string `json:"id"`
	StoreID   string `json:"storeId"`
	Method    string `json:"method"` // upi | card
	Provider  string `json:"provider"`
	Amount    int64  `json:"amount"`
	Currency  string `json:"currency"`
	Status    string `json:"status"` // pending, succeeded, failed, cancelled
	RefModule string `json:"refModule"`
	RefID     string `json:"refId"`
	RefNo     string `json:"refNo"`
	Link      string `json:"link"` // upi://pay… to show as a QR code (cashier-confirmed UPI)
	// A provider's QR code as a picture (data: URI) to show as it is. Sent once, by StartPayment.
	QRImage string `json:"qrImage"`
	// The provider reports the result (cards, a UPI provider's QR): poll the payment; the cashier can't confirm it.
	ProviderConfirmed bool      `json:"providerConfirmed"`
	ProviderRef       string    `json:"providerRef"`
	Terminal          string    `json:"terminal"` // card: our ID of the terminal (settings)
	Error             string    `json:"error"`
	UsedBy            string    `json:"usedBy"`
	CreatedAt         time.Time `json:"createdAt"`
}

const intentCols = `id, store_id, method, provider, amount, currency, status, ref_module, ref_id, ref_no, link, provider_ref, terminal, error, used_by, created_at`

func scanIntent(row pgx.Row) (PaymentIntent, error) {
	var p PaymentIntent
	err := row.Scan(&p.ID, &p.StoreID, &p.Method, &p.Provider, &p.Amount, &p.Currency, &p.Status, &p.RefModule, &p.RefID, &p.RefNo,
		&p.Link, &p.ProviderRef, &p.Terminal, &p.Error, &p.UsedBy, &p.CreatedAt)
	p.ProviderConfirmed = p.Method == "card" || p.viaQRProvider()
	if p.viaQRProvider() {
		p.Link = "" // the provider's own link to the picture: not something to draw as a QR code
	}
	return p, err
}

// cashierUPI is the provider name of UPI QR codes we build from the business's UPI ID and the cashier confirms.
const cashierUPI = "upi_qr"

// qrLife is how long a provider's QR code takes money. Razorpay's pages disagree on the shortest time allowed
// (2 or 15 minutes), so stay above both.
const qrLife = 16 * time.Minute

// viaQRProvider: a UPI payment whose QR code a provider made and confirms.
func (p PaymentIntent) viaQRProvider() bool { return p.Method == "upi" && p.Provider != cashierUPI }

type StartPaymentInput struct {
	Method    string `json:"method"` // upi | card
	Amount    int64  `json:"amount"`
	RefModule string `json:"refModule"`
	RefID     string `json:"refId"`    // the sale/order being paid
	RefNo     string `json:"refNo"`    // its number, shown to the payer
	Terminal  string `json:"terminal"` // card: the counter's terminal (settings ID); may be left out when the store has one
}

// StartPayment creates a UPI QR or pushes a charge to the store's card terminal.
func (s *Service) StartPayment(ctx context.Context, userID, storeID string, in StartPaymentInput) (PaymentIntent, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, storeID); err != nil {
		return PaymentIntent{}, err
	}
	if in.Amount <= 0 {
		return PaymentIntent{}, apperr.Invalidf("amount", "must be more than zero")
	}
	in.RefNo = truncateText(strings.TrimSpace(in.RefNo), 40)
	seller, err := s.Seller(ctx, s.pool, storeID)
	if err != nil {
		return PaymentIntent{}, err
	}
	g, err := s.growth(ctx, s.pool, seller.ID)
	if err != nil {
		return PaymentIntent{}, err
	}
	var id string
	if err := s.pool.QueryRow(ctx, `SELECT gen_random_uuid()`).Scan(&id); err != nil {
		return PaymentIntent{}, err
	}
	pi := PaymentIntent{ID: id, Method: in.Method, Amount: in.Amount, Currency: seller.Currency, Status: payments.Pending}
	switch in.Method {
	case "upi":
		if g.Payments.UPIProvider == "" && g.Payments.UPIVPA == "" {
			return PaymentIntent{}, apperr.Invalidf("upiVpa", "set the business's UPI ID in settings first")
		}
		payee := g.Payments.UPIPayee
		if payee == "" {
			payee = seller.Name
		}
		note := "Bill " + in.RefNo
		if in.RefNo == "" {
			note = seller.StoreName
		}
		if g.Payments.UPIProvider == "" {
			pi.Provider = cashierUPI
			pi.Link = payments.UPILink(g.Payments.UPIVPA, payee, in.Amount, seller.Currency, note, strings.ReplaceAll(id, "-", ""))
			break
		}
		q, acct, err := s.qrAccount(ctx, seller.ID, g.Payments.UPIProvider)
		if err != nil {
			return PaymentIntent{}, err
		}
		code, err := q.Create(ctx, acct, payments.Charge{ID: id, Amount: in.Amount, Currency: seller.Currency, Ref: in.RefNo},
			payee, note, time.Now().Add(qrLife))
		if err != nil {
			return PaymentIntent{}, &apperr.Conflict{Field: "upiProvider", Message: "couldn't make the QR code: " + err.Error()}
		}
		pi.Provider, pi.ProviderRef, pi.Link, pi.QRImage = g.Payments.UPIProvider, code.Ref, code.URL, code.Image
	case "card":
		ct, err := pickTerminal(g.Payments.Terminals, storeID, in.Terminal)
		if err != nil {
			return PaymentIntent{}, err
		}
		t, acct, err := s.terminalAccount(ctx, seller.ID, ct)
		if err != nil {
			return PaymentIntent{}, err
		}
		pi.Provider, pi.Terminal = ct.Provider, ct.ID
		ref, err := t.Start(ctx, acct, payments.Charge{ID: id, Amount: in.Amount, Currency: seller.Currency, Ref: in.RefNo})
		if err != nil {
			return PaymentIntent{}, &apperr.Conflict{Field: "terminal", Message: "the terminal didn't take the charge: " + err.Error()}
		}
		pi.ProviderRef = ref
	default:
		return PaymentIntent{}, apperr.Invalidf("method", "upi or card")
	}
	saved, err := scanIntent(s.pool.QueryRow(ctx, `INSERT INTO payment_intents (id, business_id, store_id, method, provider, amount, currency, status,
		ref_module, ref_id, ref_no, link, provider_ref, terminal, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10, $11, $12, $13, $14)
		RETURNING `+intentCols, id, seller.ID, storeID, pi.Method, pi.Provider, pi.Amount, pi.Currency, in.RefModule, in.RefID, in.RefNo,
		pi.Link, pi.ProviderRef, pi.Terminal, userID))
	saved.QRImage = pi.QRImage
	return saved, err
}

// pickTerminal finds the card terminal for a counter: the one asked for, else the store's only one.
func pickTerminal(list []CardTerminal, storeID, id string) (CardTerminal, error) {
	var here []CardTerminal
	for _, ct := range list {
		if ct.StoreID == "" || ct.StoreID == storeID {
			if id != "" && ct.ID == id {
				return ct, nil
			}
			here = append(here, ct)
		}
	}
	switch {
	case id != "":
		return CardTerminal{}, apperr.Invalidf("terminal", "this card terminal isn't set up for this store")
	case len(here) == 0:
		return CardTerminal{}, apperr.Invalidf("terminal", "set up a card terminal in settings first")
	case len(here) > 1:
		return CardTerminal{}, apperr.Invalidf("terminal", "choose this counter's card terminal")
	}
	return here[0], nil
}

// terminalAccount returns the provider of a terminal and the business's credentials plus the device's fields.
func (s *Service) terminalAccount(ctx context.Context, businessID string, ct CardTerminal) (payments.Terminal, payments.Account, error) {
	t := s.integ.Terminals[ct.Provider]
	if t == nil {
		return nil, payments.Account{}, apperr.Invalidf("terminal", ct.Provider+" is not offered by this server")
	}
	acct := payments.Account{Creds: map[string]string{}, Device: ct.Device}
	if !hasAccountFields(t) {
		return t, acct, nil
	}
	var err error
	if acct.Creds, err = s.providerCreds(ctx, businessID, ct.Provider); err != nil {
		return nil, acct, err
	}
	return t, acct, nil
}

// qrAccount returns a UPI QR provider and the business's credentials at it.
func (s *Service) qrAccount(ctx context.Context, businessID, provider string) (payments.QR, payments.Account, error) {
	q := s.integ.UPIQR[provider]
	if q == nil {
		return nil, payments.Account{}, apperr.Invalidf("upiProvider", provider+" is not offered by this server")
	}
	acct := payments.Account{Creds: map[string]string{}}
	if len(q.Fields()) == 0 {
		return q, acct, nil
	}
	var err error
	if acct.Creds, err = s.providerCreds(ctx, businessID, provider); err != nil {
		return nil, acct, err
	}
	return q, acct, nil
}

// providerCreds opens the business's sealed credentials at a provider.
func (s *Service) providerCreds(ctx context.Context, businessID, provider string) (map[string]string, error) {
	var sealed []byte
	err := s.pool.QueryRow(ctx, `SELECT decode(payments->'sealed'->>$2, 'base64') FROM business_settings WHERE business_id = $1`,
		businessID, provider).Scan(&sealed)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if len(sealed) == 0 || s.integ.Sealer == nil {
		return nil, apperr.Invalidf("credentials."+provider, "enter the business's "+provider+" account in settings first")
	}
	creds, err := s.integ.Sealer.Open(sealed)
	if err != nil {
		return nil, &apperr.Conflict{Field: "credentials." + provider, Message: err.Error()}
	}
	return creds, nil
}

// intentQR finds the provider and account of a provider-confirmed UPI intent (nil when the business has dropped
// the provider's account since).
func (s *Service) intentQR(ctx context.Context, p PaymentIntent) (payments.QR, payments.Account, payments.Charge) {
	c := payments.Charge{ID: p.ID, Amount: p.Amount, Currency: p.Currency, Ref: p.RefNo}
	bid, err := s.StoreBusiness(ctx, p.StoreID)
	if err != nil {
		return nil, payments.Account{}, c
	}
	q, acct, err := s.qrAccount(ctx, bid, p.Provider)
	if err != nil {
		return nil, acct, c
	}
	return q, acct, c
}

// intentTerminal finds the provider and account an existing card intent was started on (nil when the terminal was
// removed from settings since).
func (s *Service) intentTerminal(ctx context.Context, p PaymentIntent) (payments.Terminal, payments.Account, payments.Charge) {
	c := payments.Charge{ID: p.ID, Amount: p.Amount, Currency: p.Currency, Ref: p.RefNo}
	bid, err := s.StoreBusiness(ctx, p.StoreID)
	if err != nil {
		return nil, payments.Account{}, c
	}
	g, err := s.growth(ctx, s.pool, bid)
	if err != nil {
		return nil, payments.Account{}, c
	}
	for _, ct := range g.Payments.Terminals {
		if ct.ID == p.Terminal && ct.Provider == p.Provider {
			t, acct, err := s.terminalAccount(ctx, bid, ct)
			if err != nil {
				return nil, acct, c
			}
			return t, acct, c
		}
	}
	return nil, payments.Account{}, c
}

func (s *Service) intent(ctx context.Context, userID, storeID, id string) (PaymentIntent, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, storeID); err != nil {
		return PaymentIntent{}, err
	}
	if !apperr.IsUUID(id) {
		return PaymentIntent{}, apperr.ErrNotFound
	}
	p, err := scanIntent(s.pool.QueryRow(ctx, `SELECT `+intentCols+` FROM payment_intents WHERE id = $1 AND store_id = $2`, id, storeID))
	if errors.Is(err, pgx.ErrNoRows) {
		return p, apperr.ErrNotFound
	}
	return p, err
}

func (s *Service) setIntent(ctx context.Context, id, from, status, msg string) (PaymentIntent, error) {
	p, err := scanIntent(s.pool.QueryRow(ctx, `UPDATE payment_intents SET status = $3, error = $4, updated_at = now()
		WHERE id = $1 AND status = $2 RETURNING `+intentCols, id, from, status, msg))
	if errors.Is(err, pgx.ErrNoRows) {
		return p, &apperr.Conflict{Field: "status", Message: "this payment is no longer " + from}
	}
	return p, err
}

// PaymentStatus returns an intent, asking its provider (a card terminal's or a UPI QR one) while it is pending.
func (s *Service) PaymentStatus(ctx context.Context, userID, storeID, id string) (PaymentIntent, error) {
	p, err := s.intent(ctx, userID, storeID, id)
	if err != nil || p.Status != payments.Pending || !p.ProviderConfirmed {
		return p, err
	}
	var st, msg string
	if p.viaQRProvider() {
		q, acct, c := s.intentQR(ctx, p)
		if q == nil {
			return p, nil // the cashier can cancel it
		}
		st, msg, err = q.Status(ctx, acct, c, p.ProviderRef)
	} else {
		t, acct, c := s.intentTerminal(ctx, p)
		if t == nil {
			return p, nil // the cashier can cancel it
		}
		st, msg, err = t.Status(ctx, acct, c, p.ProviderRef)
	}
	if err != nil || st == payments.Pending {
		return p, nil // try again later
	}
	if st == payments.Succeeded {
		msg = ""
	}
	return s.setIntent(ctx, p.ID, payments.Pending, st, msg)
}

// ConfirmPayment: the cashier saw a UPI QR payment arrive. Audited, since it releases goods without a provider's
// confirmation. Not for a provider's QR code: the provider says when that is paid (the cashier can cancel it and
// take the money another way).
func (s *Service) ConfirmPayment(ctx context.Context, userID, storeID, id string) (PaymentIntent, error) {
	p, err := s.intent(ctx, userID, storeID, id)
	if err != nil {
		return p, err
	}
	if p.Method != "upi" {
		return p, apperr.Invalidf("method", "card payments are confirmed by the terminal")
	}
	if p.viaQRProvider() {
		return p, apperr.Invalidf("method", "this QR payment is confirmed by the provider: wait for it, or cancel and take the payment another way")
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE payment_intents SET status = 'succeeded', updated_at = now() WHERE id = $1 AND status = 'pending'`, id)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return &apperr.Conflict{Field: "status", Message: "this payment is no longer pending"}
		}
		bid, err := s.StoreBusiness(ctx, storeID)
		if err != nil {
			return err
		}
		return s.Audit(ctx, tx, AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, Action: "payment.upi_confirmed",
			RefModule: p.RefModule, RefID: p.RefID, Amount: p.Amount, Detail: p.RefNo})
	})
	if err != nil {
		return p, err
	}
	return s.intent(ctx, userID, storeID, id)
}

// CancelPayment stops a pending payment (customer changed their mind, wrong amount).
func (s *Service) CancelPayment(ctx context.Context, userID, storeID, id string) (PaymentIntent, error) {
	p, err := s.intent(ctx, userID, storeID, id)
	if err != nil {
		return p, err
	}
	if p.Method == "card" && p.Status == payments.Pending {
		if t, acct, c := s.intentTerminal(ctx, p); t != nil && t.Cancel(ctx, acct, c, p.ProviderRef) != nil {
			// The device may be offline (cancel here anyway) or already done: then a charged card wins.
			if st, _, err := t.Status(ctx, acct, c, p.ProviderRef); err == nil && st == payments.Succeeded {
				if _, err := s.setIntent(ctx, id, payments.Pending, payments.Succeeded, ""); err != nil {
					return p, err
				}
				return p, &apperr.Conflict{Field: "status", Message: "the card was already charged: finish the payment instead"}
			}
		}
	}
	if p.viaQRProvider() && p.Status == payments.Pending {
		if q, acct, c := s.intentQR(ctx, p); q != nil {
			if err := q.Close(ctx, acct, c, p.ProviderRef); err != nil {
				// The provider may be out of reach (cancel here anyway: the code stops taking money within qrLife) or
				// the customer has just paid: then the payment wins.
				paid := errors.Is(err, payments.ErrQRPaid)
				if !paid {
					st, _, serr := q.Status(ctx, acct, c, p.ProviderRef)
					paid = serr == nil && st == payments.Succeeded
				}
				if paid {
					if _, err := s.setIntent(ctx, id, payments.Pending, payments.Succeeded, ""); err != nil {
						return p, err
					}
					return p, &apperr.Conflict{Field: "status", Message: "the customer has already paid: finish the payment instead"}
				}
			}
		}
	}
	return s.setIntent(ctx, id, payments.Pending, payments.Cancelled, "")
}

// UsePaymentIntent checks, inside the module's payment transaction, that the intent belongs to the store,
// succeeded, is for this method and amount, and hasn't paid for anything else; then marks it used by usedBy
// ("<module>:<sale or order ID>"). Using it again for the same usedBy is fine (idempotent retries). Errors are 422
// or 409 on field intentId.
func (s *Service) UsePaymentIntent(ctx context.Context, tx pgx.Tx, storeID, intentID, method string, amount int64, usedBy string) error {
	if !apperr.IsUUID(intentID) {
		return apperr.Invalidf("intentId", "unknown payment")
	}
	var p PaymentIntent
	err := tx.QueryRow(ctx, `SELECT method, amount, status, used_by FROM payment_intents WHERE id = $1 AND store_id = $2 FOR UPDATE`,
		intentID, storeID).Scan(&p.Method, &p.Amount, &p.Status, &p.UsedBy)
	if errors.Is(err, pgx.ErrNoRows) {
		return apperr.Invalidf("intentId", "unknown payment")
	}
	if err != nil {
		return err
	}
	switch {
	case p.Method != method:
		return apperr.Invalidf("intentId", "this payment was taken by "+p.Method)
	case p.Amount != amount:
		return apperr.Invalidf("intentId", "this payment was for a different amount")
	case p.Status != payments.Succeeded:
		return &apperr.Conflict{Field: "intentId", Message: "this payment has not gone through (" + p.Status + ")"}
	case p.UsedBy == usedBy:
		return nil
	case p.UsedBy != "":
		return &apperr.Conflict{Field: "intentId", Message: "this payment already paid for something else"}
	}
	_, err = tx.Exec(ctx, `UPDATE payment_intents SET used_by = $2, updated_at = now() WHERE id = $1`, intentID, usedBy)
	return err
}
