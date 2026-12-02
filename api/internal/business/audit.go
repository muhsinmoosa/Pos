package business

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
)

// Manager approvals and the audit log. On a shared till the cashier is signed in; when they need something only a
// manager may do (void a sent dish, a big discount, a refund), the manager types their PIN on the same screen and
// the action goes through as approved by them. Every such action lands in the audit log.

func pinHash(businessID, pin string) string {
	sum := sha256.Sum256([]byte(businessID + ":" + pin))
	return hex.EncodeToString(sum[:])
}

func validPin(pin string) bool {
	if len(pin) < 4 || len(pin) > 8 {
		return false
	}
	for _, r := range pin {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// SetPin sets the caller's approval PIN for a business (4–8 digits, unique within the business).
func (s *Service) SetPin(ctx context.Context, userID, businessID, pin string) error {
	if err := s.canSee(ctx, userID, businessID); err != nil {
		return err
	}
	if !validPin(pin) {
		return apperr.Invalidf("pin", "4 to 8 digits")
	}
	_, err := s.pool.Exec(ctx, `INSERT INTO staff_pins (business_id, user_id, pin_hash) VALUES ($1, $2, $3)
		ON CONFLICT (business_id, user_id) DO UPDATE SET pin_hash = EXCLUDED.pin_hash, updated_at = now()`,
		businessID, userID, pinHash(businessID, pin))
	if _, ok := apperr.UniqueViolation(err); ok {
		return &apperr.Conflict{Field: "pin", Message: "choose a different PIN"} // don't say whose it is
	}
	return err
}

// HasPin says whether the caller has set a PIN for a business.
func (s *Service) HasPin(ctx context.Context, userID, businessID string) (bool, error) {
	var ok bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM staff_pins WHERE business_id = $1 AND user_id = $2)`, businessID, userID).Scan(&ok)
	return ok, err
}

// Approve checks that an action may go ahead at a store: the caller holds rel there, or pin belongs to someone of
// the same business who does. It returns the approver's ID ("" when the caller acted on their own permission).
// No PIN and no permission is 403 (the till then asks for one); a wrong PIN is 409 on field approvalPin.
func (s *Service) Approve(ctx context.Context, userID, storeID string, rel authz.Relation, pin string) (string, error) {
	ok, err := s.authz.Check(ctx, authz.User(userID), string(rel), authz.Store(storeID))
	if err != nil {
		return "", err
	}
	if ok {
		return "", nil
	}
	if pin == "" {
		return "", s.RequireStore(ctx, userID, rel, storeID)
	}
	if err := s.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return "", err
	}
	bid, err := s.StoreBusiness(ctx, storeID)
	if err != nil {
		return "", err
	}
	var approver string
	err = s.pool.QueryRow(ctx, `SELECT user_id FROM staff_pins WHERE business_id = $1 AND pin_hash = $2`, bid, pinHash(bid, pin)).Scan(&approver)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrApproval
	}
	if err != nil {
		return "", err
	}
	if ok, err := s.authz.Check(ctx, authz.User(approver), string(rel), authz.Store(storeID)); err != nil || !ok {
		if err == nil {
			err = ErrApproval
		}
		return "", err
	}
	return approver, nil
}

// ErrApproval: the PIN didn't match anyone allowed to approve this.
var ErrApproval = &apperr.Conflict{Field: "approvalPin", Message: "PIN not accepted for this action"}

// AuditEntry is one sensitive action.
type AuditEntry struct {
	BusinessID string
	StoreID    string
	UserID     string
	ApprovedBy string
	Action     string // "<module>.<what>", e.g. retail.refund, restaurant.void_line, shift.pay_out
	RefModule  string
	RefID      string
	Amount     int64
	Detail     string
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// Audit records an action inside the caller's transaction.
func (s *Service) Audit(ctx context.Context, tx pgx.Tx, e AuditEntry) error {
	_, err := tx.Exec(ctx, `INSERT INTO audit_log (business_id, store_id, user_id, approved_by, action, ref_module, ref_id, amount, detail)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, e.BusinessID, nullable(e.StoreID), nullable(e.UserID), nullable(e.ApprovedBy),
		e.Action, e.RefModule, e.RefID, e.Amount, e.Detail)
	return err
}

type AuditRecord struct {
	ID           int64     `json:"id"`
	StoreID      *string   `json:"storeId"`
	UserID       *string   `json:"userId"`
	UserName     string    `json:"userName"`
	ApprovedBy   *string   `json:"approvedBy"`
	ApproverName string    `json:"approverName"`
	Action       string    `json:"action"`
	RefModule    string    `json:"refModule"`
	RefID        string    `json:"refId"`
	Amount       int64     `json:"amount"`
	Detail       string    `json:"detail"`
	CreatedAt    time.Time `json:"createdAt"`
}

// AuditLog lists a business's audit entries, newest first, optionally for one store or action prefix.
func (s *Service) AuditLog(ctx context.Context, userID, businessID, storeID, action string, from, to *time.Time, limit, offset int) ([]AuditRecord, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanViewAudit, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT a.id, a.store_id, a.user_id, COALESCE(NULLIF(u.name, ''), u.email, ''), a.approved_by,
		COALESCE(NULLIF(ap.name, ''), ap.email, ''), a.action, a.ref_module, a.ref_id, a.amount, a.detail, a.created_at
		FROM audit_log a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN users ap ON ap.id = a.approved_by
		WHERE a.business_id = $1 AND ($2 = '' OR a.store_id::text = $2) AND ($3 = '' OR a.action LIKE $3 || '%')
		AND ($4::timestamptz IS NULL OR a.created_at >= $4) AND ($5::timestamptz IS NULL OR a.created_at < $5)
		ORDER BY a.id DESC LIMIT $6 OFFSET $7`, businessID, storeID, action, from, to, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AuditRecord{}
	for rows.Next() {
		var a AuditRecord
		if err := rows.Scan(&a.ID, &a.StoreID, &a.UserID, &a.UserName, &a.ApprovedBy, &a.ApproverName, &a.Action, &a.RefModule,
			&a.RefID, &a.Amount, &a.Detail, &a.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}
