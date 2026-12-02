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
// UPI QR payments are confirmed by the cashier when the payment shows on the business's UPI app (or later by a
// payment provider's webhook); card payments are confirmed by polling the terminal provider.

type PaymentIntent struct {
	ID          string    `json:"id"`
	StoreID     string    `json:"storeId"`
	Method      string    `json:"method"` // upi | card
	Provider    string    `json:"provider"`
	Amount      int64     `json:"amount"`
	Currency    string    `json:"currency"`
	Status      string    `json:"status"` // pending, succeeded, failed, cancelled
	RefModule   string    `json:"refModule"`
	RefID       string    `json:"refId"`
	RefNo       string    `json:"refNo"`
	Link        string    `json:"link"` // upi://pay… to show as a QR code
	ProviderRef string    `json:"providerRef"`
	Error       string    `json:"error"`
	UsedBy      string    `json:"usedBy"`
	CreatedAt   time.Time `json:"createdAt"`
}

const intentCols = `id, store_id, method, provider, amount, currency, status, ref_module, ref_id, ref_no, link, provider_ref, error, used_by, created_at`

func scanIntent(row pgx.Row) (PaymentIntent, error) {
	var p PaymentIntent
	err := row.Scan(&p.ID, &p.StoreID, &p.Method, &p.Provider, &p.Amount, &p.Currency, &p.Status, &p.RefModule, &p.RefID, &p.RefNo,
		&p.Link, &p.ProviderRef, &p.Error, &p.UsedBy, &p.CreatedAt)
	return p, err
}

type StartPaymentInput struct {
	Method    string `json:"method"` // upi | card
	Amount    int64  `json:"amount"`
	RefModule string `json:"refModule"`
	RefID     string `json:"refId"` // the sale/order being paid
	RefNo     string `json:"refNo"` // its number, shown to the payer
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
		if g.Payments.UPIVPA == "" {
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
		pi.Provider = "upi_qr"
		pi.Link = payments.UPILink(g.Payments.UPIVPA, payee, in.Amount, seller.Currency, note, strings.ReplaceAll(id, "-", ""))
	case "card":
		t := s.integ.Terminals[g.Payments.Terminal]
		if t == nil {
			return PaymentIntent{}, apperr.Invalidf("terminal", "set up a card terminal in settings first")
		}
		pi.Provider = g.Payments.Terminal
		ref, err := t.Start(ctx, payments.Charge{ID: id, Amount: in.Amount, Currency: seller.Currency, TerminalID: g.Payments.TerminalID, Ref: in.RefNo})
		if err != nil {
			return PaymentIntent{}, &apperr.Conflict{Field: "terminal", Message: "the terminal didn't take the charge: " + err.Error()}
		}
		pi.ProviderRef = ref
	default:
		return PaymentIntent{}, apperr.Invalidf("method", "upi or card")
	}
	return scanIntent(s.pool.QueryRow(ctx, `INSERT INTO payment_intents (id, business_id, store_id, method, provider, amount, currency, status,
		ref_module, ref_id, ref_no, link, provider_ref, terminal, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10, $11, $12, $13, $14)
		RETURNING `+intentCols, id, seller.ID, storeID, pi.Method, pi.Provider, pi.Amount, pi.Currency, in.RefModule, in.RefID, in.RefNo,
		pi.Link, pi.ProviderRef, g.Payments.TerminalID, userID))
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

// PaymentStatus returns an intent, asking the card terminal provider while it is pending.
func (s *Service) PaymentStatus(ctx context.Context, userID, storeID, id string) (PaymentIntent, error) {
	p, err := s.intent(ctx, userID, storeID, id)
	if err != nil || p.Status != payments.Pending || p.Method != "card" {
		return p, err
	}
	t := s.integ.Terminals[p.Provider]
	if t == nil {
		return p, nil
	}
	st, msg, err := t.Status(ctx, p.ProviderRef)
	if err != nil || st == payments.Pending {
		return p, nil // try again later
	}
	if st == payments.Succeeded {
		msg = ""
	}
	return s.setIntent(ctx, p.ID, payments.Pending, st, msg)
}

// ConfirmPayment: the cashier saw a UPI QR payment arrive. Audited, since it releases goods without a provider's
// confirmation.
func (s *Service) ConfirmPayment(ctx context.Context, userID, storeID, id string) (PaymentIntent, error) {
	p, err := s.intent(ctx, userID, storeID, id)
	if err != nil {
		return p, err
	}
	if p.Method != "upi" {
		return p, apperr.Invalidf("method", "card payments are confirmed by the terminal")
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
	if t := s.integ.Terminals[p.Provider]; t != nil && p.Status == payments.Pending {
		_ = t.Cancel(ctx, p.ProviderRef)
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
