package business

import (
	"context"
	"crypto/rand"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Gift vouchers and store credit. A voucher has a code and a balance and is spent like money: payment method
// "voucher" with the code. Gift vouchers are sold at a till (the money goes into the shift as "voucher", not as a
// sale) or given away with a manager's approval; store credit is issued for a return instead of cash back
// (IssueStoreCredit). Modules call RedeemVoucher / RefundToVoucher inside their transaction.

type Voucher struct {
	ID           string     `json:"id"`
	Code         string     `json:"code"`
	Kind         string     `json:"kind"` // gift | store_credit
	CustomerID   *string    `json:"customerId"`
	CustomerName string     `json:"customerName"`
	Initial      int64      `json:"initial"`
	Balance      int64      `json:"balance"`
	Sold         bool       `json:"sold"`
	ExpiresAt    *time.Time `json:"expiresAt"`
	Voided       bool       `json:"voided"`
	StoreID      *string    `json:"storeId"`
	RefModule    string     `json:"refModule"`
	RefID        string     `json:"refId"`
	Note         string     `json:"note"`
	CreatedAt    time.Time  `json:"createdAt"`
}

const voucherCols = `v.id, v.code, v.kind, v.customer_id, COALESCE(c.name, ''), v.initial, v.balance, v.sold, v.expires_at, v.voided,
	v.store_id, v.ref_module, v.ref_id, v.note, v.created_at`

const voucherFrom = ` FROM vouchers v LEFT JOIN customers c ON c.id = v.customer_id`

func scanVoucher(row pgx.Row) (Voucher, error) {
	var v Voucher
	err := row.Scan(&v.ID, &v.Code, &v.Kind, &v.CustomerID, &v.CustomerName, &v.Initial, &v.Balance, &v.Sold, &v.ExpiresAt, &v.Voided,
		&v.StoreID, &v.RefModule, &v.RefID, &v.Note, &v.CreatedAt)
	return v, err
}

// Codes avoid letters and digits that look alike (0/O, 1/I).
const codeChars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

func newVoucherCode() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	var out strings.Builder
	for i, x := range b {
		if i > 0 && i%4 == 0 {
			out.WriteByte('-')
		}
		out.WriteByte(codeChars[int(x)%len(codeChars)])
	}
	return out.String()
}

// CleanVoucherCode upper-cases a typed or scanned code and drops spaces.
func CleanVoucherCode(code string) string {
	return strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(code), " ", ""))
}

// VoucherUse says where a voucher is spent or refunded.
type VoucherUse struct {
	StoreID   string
	UserID    string
	RefModule string
	RefID     string
	RefNo     string
}

func (s *Service) voucherEntry(ctx context.Context, tx pgx.Tx, v Voucher, kind string, amount int64, u VoucherUse) (Voucher, error) {
	if _, err := tx.Exec(ctx, `INSERT INTO voucher_ledger (voucher_id, store_id, kind, amount, balance, ref_module, ref_id, ref_no, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, v.ID, nullable(u.StoreID), kind, amount, v.Balance+amount, u.RefModule, u.RefID,
		u.RefNo, nullable(u.UserID)); err != nil {
		return v, err
	}
	if _, err := tx.Exec(ctx, `UPDATE vouchers SET balance = balance + $2 WHERE id = $1`, v.ID, amount); err != nil {
		return v, err
	}
	v.Balance += amount
	return v, nil
}

func (s *Service) lockVoucher(ctx context.Context, tx pgx.Tx, businessID, code string) (Voucher, error) {
	v, err := scanVoucher(tx.QueryRow(ctx, `SELECT `+voucherCols+voucherFrom+` WHERE v.business_id = $1 AND v.code = $2 FOR UPDATE OF v`,
		businessID, CleanVoucherCode(code)))
	if errors.Is(err, pgx.ErrNoRows) {
		return v, apperr.Invalidf("voucherCode", "unknown voucher code")
	}
	return v, err
}

// RedeemVoucher spends amount from a voucher as payment method "voucher", inside the module's transaction.
// 422 (field voucherCode) for an unknown code; 409 (field voucherCode) when it is void, expired or hasn't enough.
func (s *Service) RedeemVoucher(ctx context.Context, tx pgx.Tx, businessID, code string, amount int64, u VoucherUse) (Voucher, error) {
	if amount <= 0 {
		return Voucher{}, apperr.Invalidf("amount", "must be more than zero")
	}
	v, err := s.lockVoucher(ctx, tx, businessID, code)
	if err != nil {
		return v, err
	}
	switch {
	case v.Voided:
		return v, &apperr.Conflict{Field: "voucherCode", Message: "this voucher was cancelled"}
	case v.ExpiresAt != nil && v.ExpiresAt.Before(time.Now()):
		return v, &apperr.Conflict{Field: "voucherCode", Message: "this voucher has expired"}
	case v.Balance < amount:
		return v, &apperr.Conflict{Field: "voucherCode", Message: "the voucher has only " + itoa(v.Balance) + " left"}
	}
	return s.voucherEntry(ctx, tx, v, "redeem", -amount, u)
}

// RefundToVoucher puts amount back on the voucher a refunded sale was paid with (even if it has expired since).
func (s *Service) RefundToVoucher(ctx context.Context, tx pgx.Tx, businessID, code string, amount int64, u VoucherUse) (Voucher, error) {
	if amount <= 0 {
		return Voucher{}, apperr.Invalidf("amount", "must be more than zero")
	}
	v, err := s.lockVoucher(ctx, tx, businessID, code)
	if err != nil {
		return v, err
	}
	return s.voucherEntry(ctx, tx, v, "refund", amount, u)
}

// StoreCredit is a credit note paid out as a voucher instead of cash.
type StoreCredit struct {
	CustomerID string // optional
	ValidDays  int    // 0 = no expiry
	VoucherUse
}

// IssueStoreCredit makes a store-credit voucher for amount inside the module's refund transaction (record the
// refund's payment as method "voucher" with the returned code). The customer spends it like a gift voucher.
func (s *Service) IssueStoreCredit(ctx context.Context, tx pgx.Tx, businessID string, amount int64, sc StoreCredit) (Voucher, error) {
	return s.issue(ctx, tx, businessID, issueRow{kind: "store_credit", amount: amount, customerID: sc.CustomerID, validDays: sc.ValidDays,
		use: sc.VoucherUse})
}

type issueRow struct {
	kind, code, customerID, note string
	amount                       int64
	sold                         bool
	validDays                    int
	use                          VoucherUse
}

func (s *Service) issue(ctx context.Context, tx pgx.Tx, businessID string, r issueRow) (Voucher, error) {
	if r.amount <= 0 {
		return Voucher{}, apperr.Invalidf("amount", "must be more than zero")
	}
	if r.customerID != "" {
		if _, err := s.CustomerForSale(ctx, tx, businessID, r.customerID); err != nil {
			return Voucher{}, err
		}
	}
	var expires *time.Time
	if r.validDays > 0 {
		t := time.Now().AddDate(0, 0, r.validDays)
		expires = &t
	}
	code := r.code
	for attempt := 0; ; attempt++ {
		if r.code == "" {
			code = newVoucherCode()
		}
		var id string
		_, err := tx.Exec(ctx, `SAVEPOINT voucher_code`)
		if err != nil {
			return Voucher{}, err
		}
		err = tx.QueryRow(ctx, `INSERT INTO vouchers (business_id, code, kind, customer_id, initial, balance, sold, expires_at, store_id,
			ref_module, ref_id, note, created_by) VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
			businessID, code, r.kind, nullable(r.customerID), r.amount, r.sold, expires, nullable(r.use.StoreID), r.use.RefModule, r.use.RefID,
			r.note, nullable(r.use.UserID)).Scan(&id)
		if _, dup := apperr.UniqueViolation(err); dup {
			if _, err := tx.Exec(ctx, `ROLLBACK TO SAVEPOINT voucher_code`); err != nil {
				return Voucher{}, err
			}
			if r.code != "" || attempt > 3 {
				return Voucher{}, &apperr.Conflict{Field: "code", Message: "this code is already used"}
			}
			continue
		}
		if err != nil {
			return Voucher{}, err
		}
		v, err := s.lockVoucher(ctx, tx, businessID, code)
		if err != nil {
			return v, err
		}
		return s.voucherEntry(ctx, tx, v, "issue", r.amount, r.use)
	}
}

type IssueVoucherInput struct {
	StoreID    string `json:"storeId"`
	Amount     int64  `json:"amount"`
	Sold       bool   `json:"sold"`   // true: the customer pays for it now (method); false: given away (manager)
	Method     string `json:"method"` // how it was paid, when sold
	CustomerID string `json:"customerId"`
	Code       string `json:"code"` // optional: a pre-printed card's code
	ValidDays  int    `json:"validDays"`
	Note       string `json:"note"`
	Pin        string `json:"approvalPin"`
}

// IssueVoucher sells or gives a gift voucher at a store. Selling records the money in the caller's shift (kind
// "voucher"); giving one away needs a manager (directly or by PIN) and is audited.
func (s *Service) IssueVoucher(ctx context.Context, userID, businessID string, in IssueVoucherInput) (Voucher, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, in.StoreID); err != nil {
		return Voucher{}, err
	}
	if bid, err := s.StoreBusiness(ctx, in.StoreID); err != nil || bid != businessID {
		return Voucher{}, apperr.ErrNotFound
	}
	in.Code = CleanVoucherCode(in.Code)
	if in.Code != "" && (len(in.Code) < 4 || len(in.Code) > 32 || strings.Trim(in.Code, codeChars+"01IO-") != "") {
		return Voucher{}, apperr.Invalidf("code", "4 to 32 letters, digits and dashes")
	}
	if in.ValidDays < 0 || in.ValidDays > 3650 {
		return Voucher{}, apperr.Invalidf("validDays", "0 (no expiry) to 3650")
	}
	in.Note = strings.TrimSpace(in.Note)
	if utf8.RuneCountInString(in.Note) > 200 {
		return Voucher{}, apperr.Invalidf("note", "too long")
	}
	approver := ""
	if in.Sold {
		if !payMethods[in.Method] {
			return Voucher{}, apperr.Invalidf("method", "cash, card, upi, bank, cheque or other")
		}
	} else {
		var err error
		if approver, err = s.Approve(ctx, userID, in.StoreID, authz.CanApprove, in.Pin); err != nil {
			return Voucher{}, err
		}
	}
	var v Voucher
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		v, err = s.issue(ctx, tx, businessID, issueRow{kind: "gift", code: in.Code, customerID: in.CustomerID, note: in.Note, amount: in.Amount,
			sold: in.Sold, validDays: in.ValidDays, use: VoucherUse{StoreID: in.StoreID, UserID: userID, RefModule: "core"}})
		if err != nil {
			return err
		}
		if in.Sold {
			return s.RecordPayment(ctx, tx, Payment{StoreID: in.StoreID, UserID: userID, Kind: "voucher", Method: in.Method, Amount: in.Amount,
				RefModule: "core", RefID: v.ID, Note: "Gift voucher " + v.Code})
		}
		return s.Audit(ctx, tx, AuditEntry{BusinessID: businessID, StoreID: in.StoreID, UserID: userID, ApprovedBy: approver,
			Action: "voucher.give", RefModule: "core", RefID: v.ID, Amount: in.Amount, Detail: in.Note})
	})
	return v, err
}

// Vouchers lists a business's vouchers, newest first; q matches the code or the customer's name.
func (s *Service) Vouchers(ctx context.Context, userID, businessID, q string, activeOnly bool, limit, offset int) ([]Voucher, error) {
	if err := s.customerAccess(ctx, userID, businessID); err != nil {
		return nil, err
	}
	q = strings.ToLower(strings.TrimSpace(q))
	rows, err := s.pool.Query(ctx, `SELECT `+voucherCols+voucherFrom+` WHERE v.business_id = $1
		AND ($2 = '' OR lower(v.code) LIKE '%' || $2 || '%' OR lower(c.name) LIKE '%' || $2 || '%')
		AND (NOT $3 OR (v.balance > 0 AND NOT v.voided AND (v.expires_at IS NULL OR v.expires_at > now())))
		ORDER BY v.created_at DESC LIMIT $4 OFFSET $5`, businessID, q, activeOnly, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Voucher{}
	for rows.Next() {
		v, err := scanVoucher(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// VoucherByCode is the till's balance check.
func (s *Service) VoucherByCode(ctx context.Context, userID, businessID, code string) (Voucher, error) {
	if err := s.customerAccess(ctx, userID, businessID); err != nil {
		return Voucher{}, err
	}
	return s.voucher(ctx, s.pool, businessID, code)
}

func (s *Service) voucher(ctx context.Context, q module.Querier, businessID, code string) (Voucher, error) {
	v, err := scanVoucher(q.QueryRow(ctx, `SELECT `+voucherCols+voucherFrom+` WHERE v.business_id = $1 AND v.code = $2`, businessID, CleanVoucherCode(code)))
	if errors.Is(err, pgx.ErrNoRows) {
		return v, apperr.ErrNotFound
	}
	return v, err
}

// VoidVoucher cancels a voucher's remaining balance (owners/admins; audited).
func (s *Service) VoidVoucher(ctx context.Context, userID, businessID, code, reason string) (Voucher, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageCustomers, businessID); err != nil {
		return Voucher{}, err
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return Voucher{}, apperr.Invalidf("reason", "say why")
	}
	var v Voucher
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		if v, err = s.lockVoucher(ctx, tx, businessID, code); err != nil {
			return apperr.ErrNotFound
		}
		if v.Voided {
			return &apperr.Conflict{Field: "voucherCode", Message: "already cancelled"}
		}
		left := v.Balance
		if left > 0 {
			if v, err = s.voucherEntry(ctx, tx, v, "void", -left, VoucherUse{UserID: userID, RefModule: "core"}); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE vouchers SET voided = true WHERE id = $1`, v.ID); err != nil {
			return err
		}
		v.Voided = true
		return s.Audit(ctx, tx, AuditEntry{BusinessID: businessID, UserID: userID, Action: "voucher.void", RefModule: "core",
			RefID: v.ID, Amount: left, Detail: reason})
	})
	return v, err
}
