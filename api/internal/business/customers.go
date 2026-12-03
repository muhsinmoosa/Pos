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
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Customers belong to the business, so every module and location shares them. A customer with a credit limit can
// buy on account (khata): modules call ChargeCustomer when a sale is paid "on account", and the customer settles
// later with PayDues. balance > 0 is what they owe.

type Customer struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Phone        string `json:"phone"`
	Email        string `json:"email"`
	TaxID        string `json:"taxId"`  // their GSTIN/VAT number: makes their invoices B2B
	Region       string `json:"region"` // their state, for place of supply
	Address      string `json:"address"`
	Notes        string `json:"notes"`
	CreditLimit  int64  `json:"creditLimit"`
	Balance      int64  `json:"balance"`
	Points       int64  `json:"points"`       // loyalty points
	MessageOptIn bool   `json:"messageOptIn"` // agreed to bills and reminders by WhatsApp/SMS
	// MarketingOptIn: agreed to offers (campaigns); turning it off is the customer's opt-out.
	MarketingOptIn bool      `json:"marketingOptIn"`
	Birthday       *string   `json:"birthday"` // YYYY-MM-DD, for birthday offers
	Archived       bool      `json:"archived"`
	CreatedAt      time.Time `json:"createdAt"`
}

const customerCols = `id, name, phone, email, tax_id, region, address, notes, credit_limit, balance, points, message_opt_in,
	marketing_opt_in, to_char(birthday, 'YYYY-MM-DD'), archived, created_at`

func scanCustomer(row pgx.Row) (Customer, error) {
	var c Customer
	err := row.Scan(&c.ID, &c.Name, &c.Phone, &c.Email, &c.TaxID, &c.Region, &c.Address, &c.Notes, &c.CreditLimit,
		&c.Balance, &c.Points, &c.MessageOptIn, &c.MarketingOptIn, &c.Birthday, &c.Archived, &c.CreatedAt)
	return c, err
}

type CustomerInput struct {
	Name         string `json:"name"`
	Phone        string `json:"phone"`
	Email        string `json:"email"`
	TaxID        string `json:"taxId"`
	Region       string `json:"region"`
	Address      string `json:"address"`
	Notes        string `json:"notes"`
	CreditLimit  int64  `json:"creditLimit"`
	MessageOptIn bool   `json:"messageOptIn"`
	// MarketingOptIn and Birthday: nil keeps what the customer has (older apps don't send them).
	MarketingOptIn *bool   `json:"marketingOptIn"`
	Birthday       *string `json:"birthday"` // YYYY-MM-DD; "" clears it
	Archived       bool    `json:"archived"`
}

func (in *CustomerInput) clean() error {
	var err error
	if in.Name, err = cleanName("name", in.Name, 120); err != nil {
		return err
	}
	in.Phone = strings.Map(func(r rune) rune { // keep digits and a leading +
		if r >= '0' && r <= '9' || r == '+' {
			return r
		}
		return -1
	}, in.Phone)
	in.Email = strings.ToLower(strings.TrimSpace(in.Email))
	in.TaxID = strings.ToUpper(strings.TrimSpace(in.TaxID))
	in.Region = strings.TrimSpace(in.Region)
	in.Address = strings.TrimSpace(in.Address)
	in.Notes = strings.TrimSpace(in.Notes)
	if len(in.Phone) > 20 {
		return apperr.Invalidf("phone", "too long")
	}
	if in.Email != "" && (!strings.Contains(in.Email, "@") || len(in.Email) > 200) {
		return apperr.Invalidf("email", "not an email address")
	}
	if len(in.TaxID) > 40 || len(in.Region) > 20 {
		return apperr.Invalidf("taxId", "too long")
	}
	if gstinRe.MatchString(in.TaxID) && in.Region == "" {
		in.Region = in.TaxID[:2]
	}
	if utf8.RuneCountInString(in.Address) > 400 || utf8.RuneCountInString(in.Notes) > 1000 {
		return apperr.Invalidf("notes", "too long")
	}
	if in.CreditLimit < 0 {
		return apperr.Invalidf("creditLimit", "can't be negative")
	}
	if in.Birthday != nil {
		b := strings.TrimSpace(*in.Birthday)
		if b != "" {
			d, err := time.Parse("2006-01-02", b)
			if err != nil || d.After(time.Now()) || d.Year() < 1900 {
				return apperr.Invalidf("birthday", "a date like 1990-05-14")
			}
		}
		in.Birthday = &b
	}
	return nil
}

// marketing and birthday are what to store: the input's, or the customer's own when the input leaves them out.
func (in CustomerInput) marketing(old Customer) (bool, *string) {
	m, b := old.MarketingOptIn, old.Birthday
	if in.MarketingOptIn != nil {
		m = *in.MarketingOptIn
	}
	if in.Birthday != nil {
		b = in.Birthday
		if *b == "" {
			b = nil
		}
	}
	return m, b
}

// customerAccess: business owners/admins, and staff of any of the business's stores.
func (s *Service) customerAccess(ctx context.Context, userID, businessID string) error {
	return s.canSee(ctx, userID, businessID)
}

func (s *Service) canManageCustomers(ctx context.Context, userID, businessID string) (bool, error) {
	return s.authz.Check(ctx, authz.User(userID), string(authz.CanManageCustomers), authz.Business(businessID))
}

// Customers searches by name, phone, email or tax ID. ?due=true lists only those who owe money.
func (s *Service) Customers(ctx context.Context, userID, businessID, q string, dueOnly bool, limit, offset int) ([]Customer, int, error) {
	if err := s.customerAccess(ctx, userID, businessID); err != nil {
		return nil, 0, err
	}
	where := ` WHERE business_id = $1 AND NOT archived AND ($2 = '' OR lower(name) LIKE '%' || $2 || '%' OR phone LIKE '%' || $2 || '%'
		OR lower(email) LIKE '%' || $2 || '%' OR lower(tax_id) LIKE '%' || $2 || '%') AND (NOT $3 OR balance > 0)`
	q = strings.ToLower(strings.TrimSpace(q))
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM customers`+where, businessID, q, dueOnly).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+customerCols+` FROM customers`+where+` ORDER BY lower(name) LIMIT $4 OFFSET $5`,
		businessID, q, dueOnly, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []Customer{}
	for rows.Next() {
		c, err := scanCustomer(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, c)
	}
	return out, total, rows.Err()
}

func (s *Service) GetCustomer(ctx context.Context, userID, businessID, id string) (Customer, error) {
	if err := s.customerAccess(ctx, userID, businessID); err != nil {
		return Customer{}, err
	}
	return s.customer(ctx, s.pool, businessID, id)
}

func (s *Service) customer(ctx context.Context, q module.Querier, businessID, id string) (Customer, error) {
	if !apperr.IsUUID(id) {
		return Customer{}, apperr.ErrNotFound
	}
	c, err := scanCustomer(q.QueryRow(ctx, `SELECT `+customerCols+` FROM customers WHERE id = $1 AND business_id = $2`, id, businessID))
	if errors.Is(err, pgx.ErrNoRows) {
		return c, apperr.ErrNotFound
	}
	return c, err
}

func phoneConflict(err error) error {
	if _, ok := apperr.UniqueViolation(err); ok {
		return &apperr.Conflict{Field: "phone", Message: "another customer has this phone number"}
	}
	return err
}

// CreateCustomer: any staff member can add one at the till; only owners/admins can give credit.
func (s *Service) CreateCustomer(ctx context.Context, userID, businessID string, in CustomerInput) (Customer, error) {
	if err := s.customerAccess(ctx, userID, businessID); err != nil {
		return Customer{}, err
	}
	if err := in.clean(); err != nil {
		return Customer{}, err
	}
	if in.CreditLimit > 0 {
		if ok, err := s.canManageCustomers(ctx, userID, businessID); err != nil || !ok {
			if err == nil {
				err = apperr.ErrForbidden
			}
			return Customer{}, err
		}
	}
	marketing, birthday := in.marketing(Customer{})
	c, err := scanCustomer(s.pool.QueryRow(ctx, `INSERT INTO customers (business_id, name, phone, email, tax_id, region, address, notes, credit_limit,
		message_opt_in, marketing_opt_in, birthday) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::date) RETURNING `+customerCols,
		businessID, in.Name, in.Phone, in.Email, in.TaxID, in.Region, in.Address, in.Notes, in.CreditLimit, in.MessageOptIn, marketing, birthday))
	return c, phoneConflict(err)
}

// UpdateCustomer: staff edit contact details; the credit limit and archiving need can_manage_customers.
func (s *Service) UpdateCustomer(ctx context.Context, userID, businessID, id string, in CustomerInput) (Customer, error) {
	if err := s.customerAccess(ctx, userID, businessID); err != nil {
		return Customer{}, err
	}
	if err := in.clean(); err != nil {
		return Customer{}, err
	}
	old, err := s.customer(ctx, s.pool, businessID, id)
	if err != nil {
		return old, err
	}
	if in.CreditLimit != old.CreditLimit || in.Archived != old.Archived {
		if ok, err := s.canManageCustomers(ctx, userID, businessID); err != nil || !ok {
			if err == nil {
				err = apperr.ErrForbidden
			}
			return Customer{}, err
		}
	}
	marketing, birthday := in.marketing(old)
	c, err := scanCustomer(s.pool.QueryRow(ctx, `UPDATE customers SET name = $3, phone = $4, email = $5, tax_id = $6, region = $7,
		address = $8, notes = $9, credit_limit = $10, archived = $11, message_opt_in = $12, marketing_opt_in = $13, birthday = $14::date,
		updated_at = now() WHERE id = $1 AND business_id = $2 RETURNING `+customerCols,
		id, businessID, in.Name, in.Phone, in.Email, in.TaxID, in.Region, in.Address, in.Notes, in.CreditLimit, in.Archived, in.MessageOptIn,
		marketing, birthday))
	return c, phoneConflict(err)
}

type LedgerEntry struct {
	ID        int64     `json:"id"`
	StoreID   *string   `json:"storeId"`
	Kind      string    `json:"kind"`
	Amount    int64     `json:"amount"`
	Balance   int64     `json:"balance"`
	Method    string    `json:"method"`
	RefModule string    `json:"refModule"`
	RefID     string    `json:"refId"`
	RefNo     string    `json:"refNo"`
	Note      string    `json:"note"`
	CreatedBy *string   `json:"createdBy"`
	CreatedAt time.Time `json:"createdAt"`
}

// Ledger is a customer's account statement, newest first.
func (s *Service) Ledger(ctx context.Context, userID, businessID, id string, limit, offset int) ([]LedgerEntry, error) {
	if _, err := s.GetCustomer(ctx, userID, businessID, id); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, store_id, kind, amount, balance, method, ref_module, ref_id, ref_no, note, created_by, created_at
		FROM customer_ledger WHERE customer_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`, id, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []LedgerEntry{}
	for rows.Next() {
		var e LedgerEntry
		if err := rows.Scan(&e.ID, &e.StoreID, &e.Kind, &e.Amount, &e.Balance, &e.Method, &e.RefModule, &e.RefID, &e.RefNo,
			&e.Note, &e.CreatedBy, &e.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// Entry is a ledger change made by a module or the dues counter.
type Entry struct {
	StoreID   string
	Kind      string // charge, payment, refund, adjustment
	Amount    int64  // > 0 adds to what they owe
	Method    string
	RefModule string
	RefID     string
	RefNo     string
	Note      string
	UserID    string
}

// post writes a ledger entry and moves the balance, locking the customer row. A charge may not take the balance
// over the credit limit.
func (s *Service) post(ctx context.Context, tx pgx.Tx, businessID, customerID string, e Entry) (Customer, error) {
	if e.Amount == 0 {
		return Customer{}, apperr.Invalidf("amount", "must not be zero")
	}
	var balance, limit int64
	var archived bool
	err := tx.QueryRow(ctx, `SELECT balance, credit_limit, archived FROM customers WHERE id = $1 AND business_id = $2 FOR UPDATE`,
		customerID, businessID).Scan(&balance, &limit, &archived)
	if errors.Is(err, pgx.ErrNoRows) {
		return Customer{}, apperr.Invalidf("customerId", "unknown customer")
	}
	if err != nil {
		return Customer{}, err
	}
	if e.Kind == "charge" {
		if limit == 0 {
			return Customer{}, apperr.Invalidf("customerId", "this customer has no credit account")
		}
		if archived {
			return Customer{}, apperr.Invalidf("customerId", "this customer is archived")
		}
		if balance+e.Amount > limit {
			return Customer{}, &apperr.Conflict{Field: "customerId", Message: "over the customer's credit limit"}
		}
	}
	var store *string
	if e.StoreID != "" {
		store = &e.StoreID
	}
	var user *string
	if e.UserID != "" {
		user = &e.UserID
	}
	if _, err := tx.Exec(ctx, `INSERT INTO customer_ledger (customer_id, store_id, kind, amount, balance, method, ref_module, ref_id, ref_no, note, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, customerID, store, e.Kind, e.Amount, balance+e.Amount, e.Method,
		e.RefModule, e.RefID, e.RefNo, e.Note, user); err != nil {
		return Customer{}, err
	}
	return scanCustomer(tx.QueryRow(ctx, `UPDATE customers SET balance = balance + $2, updated_at = now() WHERE id = $1 RETURNING `+customerCols,
		customerID, e.Amount))
}

// ChargeCustomer puts a sale on a customer's account inside the module's transaction (payment method "account").
func (s *Service) ChargeCustomer(ctx context.Context, tx pgx.Tx, businessID, customerID string, e Entry) error {
	e.Kind = "charge"
	_, err := s.post(ctx, tx, businessID, customerID, e)
	return err
}

// CreditCustomer takes a refund of an account sale back off what the customer owes.
func (s *Service) CreditCustomer(ctx context.Context, tx pgx.Tx, businessID, customerID string, e Entry) error {
	e.Kind = "refund"
	if e.Amount > 0 {
		e.Amount = -e.Amount
	}
	_, err := s.post(ctx, tx, businessID, customerID, e)
	return err
}

// CustomerForSale is what a module needs about a sale's customer: it checks the customer belongs to the business.
func (s *Service) CustomerForSale(ctx context.Context, q module.Querier, businessID, id string) (Customer, error) {
	c, err := s.customer(ctx, q, businessID, id)
	if errors.Is(err, apperr.ErrNotFound) {
		return c, apperr.Invalidf("customerId", "unknown customer")
	}
	return c, err
}

type DuesInput struct {
	StoreID string `json:"storeId"`
	Amount  int64  `json:"amount"`
	Method  string `json:"method"`
	Note    string `json:"note"`
}

var payMethods = map[string]bool{"cash": true, "card": true, "upi": true, "bank": true, "cheque": true, "other": true}

// PayDues records a customer paying off their account at a store; cash goes into the caller's open shift.
func (s *Service) PayDues(ctx context.Context, userID, businessID, id string, in DuesInput) (Customer, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, in.StoreID); err != nil {
		return Customer{}, err
	}
	if bid, err := s.StoreBusiness(ctx, in.StoreID); err != nil || bid != businessID {
		return Customer{}, apperr.ErrNotFound
	}
	if in.Amount <= 0 {
		return Customer{}, apperr.Invalidf("amount", "must be more than zero")
	}
	if !payMethods[in.Method] {
		return Customer{}, apperr.Invalidf("method", "cash, card, upi, bank, cheque or other")
	}
	var c Customer
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		c, err = s.post(ctx, tx, businessID, id, Entry{StoreID: in.StoreID, Kind: "payment", Amount: -in.Amount,
			Method: in.Method, Note: strings.TrimSpace(in.Note), UserID: userID})
		if errors.Is(err, apperr.ErrNotFound) || isInvalid(err, "customerId") {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		return s.RecordPayment(ctx, tx, Payment{StoreID: in.StoreID, UserID: userID, Kind: "due", Method: in.Method,
			Amount: in.Amount, RefModule: "core", RefID: id, Note: "Dues from " + c.Name})
	})
	return c, err
}

type AdjustInput struct {
	Amount int64  `json:"amount"` // > 0 adds to what they owe
	Note   string `json:"note"`
}

// AdjustBalance corrects a balance (opening balance, write-off); owners/admins only, and it is audited.
func (s *Service) AdjustBalance(ctx context.Context, userID, businessID, id string, in AdjustInput) (Customer, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageCustomers, businessID); err != nil {
		return Customer{}, err
	}
	in.Note = strings.TrimSpace(in.Note)
	if in.Note == "" {
		return Customer{}, apperr.Invalidf("note", "say why")
	}
	var c Customer
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		if c, err = s.post(ctx, tx, businessID, id, Entry{Kind: "adjustment", Amount: in.Amount, Note: in.Note, UserID: userID}); err != nil {
			if isInvalid(err, "customerId") {
				return apperr.ErrNotFound
			}
			return err
		}
		return s.Audit(ctx, tx, AuditEntry{BusinessID: businessID, UserID: userID, Action: "customer.adjust_balance",
			RefModule: "core", RefID: id, Amount: in.Amount, Detail: in.Note})
	})
	return c, err
}

func isInvalid(err error, field string) bool {
	var inv *apperr.Invalid
	return errors.As(err, &inv) && inv.Field == field
}
