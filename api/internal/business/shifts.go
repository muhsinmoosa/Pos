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
)

// A shift is one person's session at a till: opened with a cash float, closed with a count. Every module reports
// the money it takes with RecordPayment, so the close (Z) report is the same for a supermarket and a restaurant.
// A store with require_shift refuses payments from someone with no open shift.

type Shift struct {
	ID           string     `json:"id"`
	StoreID      string     `json:"storeId"`
	Register     string     `json:"register"`
	OpenedBy     string     `json:"openedBy"`
	OpenedByName string     `json:"openedByName"`
	OpenedAt     time.Time  `json:"openedAt"`
	OpeningFloat int64      `json:"openingFloat"`
	ClosedBy     *string    `json:"closedBy"`
	ClosedAt     *time.Time `json:"closedAt"`
	CountedCash  *int64     `json:"countedCash"`
	ExpectedCash *int64     `json:"expectedCash"`
	Note         string     `json:"note"`
}

const shiftCols = `sh.id, sh.store_id, sh.register, sh.opened_by, COALESCE(NULLIF(u.name, ''), u.email), sh.opened_at, sh.opening_float,
	sh.closed_by, sh.closed_at, sh.counted_cash, sh.expected_cash, sh.note`

const shiftFrom = ` FROM shifts sh JOIN users u ON u.id = sh.opened_by`

func scanShift(row pgx.Row) (Shift, error) {
	var sh Shift
	err := row.Scan(&sh.ID, &sh.StoreID, &sh.Register, &sh.OpenedBy, &sh.OpenedByName, &sh.OpenedAt, &sh.OpeningFloat,
		&sh.ClosedBy, &sh.ClosedAt, &sh.CountedCash, &sh.ExpectedCash, &sh.Note)
	return sh, err
}

// Payment is money a module took or gave back.
type Payment struct {
	StoreID   string
	UserID    string
	Kind      string // sale, refund, due, voucher (gift voucher sold), pay_in, pay_out
	Method    string // cash, card, upi, account…
	Amount    int64  // > 0 came in
	RefModule string
	RefID     string
	Note      string
}

// RecordPayment adds a payment to the user's open shift at the store, inside the module's transaction. Without an
// open shift it does nothing, unless the store requires shifts (409).
func (s *Service) RecordPayment(ctx context.Context, tx pgx.Tx, p Payment) error {
	if p.Amount == 0 {
		return nil
	}
	var shiftID *string
	var required bool
	err := tx.QueryRow(ctx, `SELECT (SELECT id FROM shifts WHERE store_id = st.id AND opened_by = $2 AND closed_at IS NULL), st.require_shift
		FROM stores st WHERE st.id = $1`, p.StoreID, p.UserID).Scan(&shiftID, &required)
	if err != nil {
		return err
	}
	if shiftID == nil {
		if required {
			return &apperr.Conflict{Field: "shift", Message: "open a shift before taking payments"}
		}
		return nil
	}
	_, err = tx.Exec(ctx, `INSERT INTO shift_payments (shift_id, kind, method, amount, ref_module, ref_id, note, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, *shiftID, p.Kind, p.Method, p.Amount, p.RefModule, p.RefID, p.Note, p.UserID)
	return err
}

// CurrentShift is the caller's open shift at a store (nil if none).
func (s *Service) CurrentShift(ctx context.Context, userID, storeID string) (*Shift, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, storeID); err != nil {
		return nil, err
	}
	sh, err := scanShift(s.pool.QueryRow(ctx, `SELECT `+shiftCols+shiftFrom+` WHERE sh.store_id = $1 AND sh.opened_by = $2 AND sh.closed_at IS NULL`,
		storeID, userID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &sh, err
}

type OpenShiftInput struct {
	Register     string `json:"register"`
	OpeningFloat int64  `json:"openingFloat"`
}

func (s *Service) OpenShift(ctx context.Context, userID, storeID string, in OpenShiftInput) (Shift, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, storeID); err != nil {
		return Shift{}, err
	}
	in.Register = strings.TrimSpace(in.Register)
	if in.Register == "" {
		in.Register = "Main"
	}
	if utf8.RuneCountInString(in.Register) > 40 {
		return Shift{}, apperr.Invalidf("register", "too long")
	}
	if in.OpeningFloat < 0 {
		return Shift{}, apperr.Invalidf("openingFloat", "can't be negative")
	}
	var id string
	err := s.pool.QueryRow(ctx, `INSERT INTO shifts (store_id, register, opened_by, opening_float) VALUES ($1, $2, $3, $4) RETURNING id`,
		storeID, in.Register, userID, in.OpeningFloat).Scan(&id)
	if _, ok := apperr.UniqueViolation(err); ok {
		return Shift{}, &apperr.Conflict{Field: "shift", Message: "you already have a shift open here"}
	}
	if err != nil {
		return Shift{}, err
	}
	return s.shift(ctx, id)
}

func (s *Service) shift(ctx context.Context, id string) (Shift, error) {
	sh, err := scanShift(s.pool.QueryRow(ctx, `SELECT `+shiftCols+shiftFrom+` WHERE sh.id = $1`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return sh, apperr.ErrNotFound
	}
	return sh, err
}

// shiftFor loads a shift of the store that the caller may act on: their own, or any if they can approve.
func (s *Service) shiftFor(ctx context.Context, userID, storeID, id string) (Shift, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, storeID); err != nil {
		return Shift{}, err
	}
	if !apperr.IsUUID(id) {
		return Shift{}, apperr.ErrNotFound
	}
	sh, err := s.shift(ctx, id)
	if err != nil || sh.StoreID != storeID {
		return Shift{}, apperr.ErrNotFound
	}
	if sh.OpenedBy != userID {
		if err := s.RequireStore(ctx, userID, authz.CanApprove, storeID); err != nil {
			return Shift{}, apperr.ErrNotFound
		}
	}
	return sh, nil
}

type CashInput struct {
	Kind   string `json:"kind"` // pay_in or pay_out
	Amount int64  `json:"amount"`
	Note   string `json:"note"`
	Pin    string `json:"approvalPin"` // a manager's PIN when the caller can't pay out themselves
}

// MoveCash records cash put into or taken out of the drawer (change brought in, petty expenses). Taking cash out
// needs a manager, directly or by PIN, and is audited.
func (s *Service) MoveCash(ctx context.Context, userID, storeID, shiftID string, in CashInput) (ShiftReport, error) {
	sh, err := s.shiftFor(ctx, userID, storeID, shiftID)
	if err != nil {
		return ShiftReport{}, err
	}
	if sh.ClosedAt != nil {
		return ShiftReport{}, &apperr.Conflict{Field: "shift", Message: "this shift is closed"}
	}
	if in.Kind != "pay_in" && in.Kind != "pay_out" {
		return ShiftReport{}, apperr.Invalidf("kind", "pay_in or pay_out")
	}
	if in.Amount <= 0 {
		return ShiftReport{}, apperr.Invalidf("amount", "must be more than zero")
	}
	in.Note = strings.TrimSpace(in.Note)
	if in.Note == "" {
		return ShiftReport{}, apperr.Invalidf("note", "say what it was for")
	}
	approver := ""
	if in.Kind == "pay_out" {
		if approver, err = s.Approve(ctx, userID, storeID, authz.CanApprove, in.Pin); err != nil {
			return ShiftReport{}, err
		}
	}
	amount := in.Amount
	if in.Kind == "pay_out" {
		amount = -amount
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO shift_payments (shift_id, kind, method, amount, note, created_by) VALUES ($1, $2, 'cash', $3, $4, $5)`,
			sh.ID, in.Kind, amount, in.Note, userID); err != nil {
			return err
		}
		if in.Kind != "pay_out" {
			return nil
		}
		bid, err := s.StoreBusiness(ctx, storeID)
		if err != nil {
			return err
		}
		return s.Audit(ctx, tx, AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, ApprovedBy: approver,
			Action: "shift.pay_out", RefModule: "core", RefID: sh.ID, Amount: in.Amount, Detail: in.Note})
	})
	if err != nil {
		return ShiftReport{}, err
	}
	return s.report(ctx, sh.ID)
}

// MethodTotal sums one payment method in a shift.
type MethodTotal struct {
	Method string `json:"method"`
	Amount int64  `json:"amount"`
	Count  int    `json:"count"`
}

// ShiftReport is the X report while a shift is open and the Z report once it is closed.
type ShiftReport struct {
	Shift
	Sales        int64         `json:"sales"`    // money in from sales (all methods)
	Refunds      int64         `json:"refunds"`  // money paid back (negative)
	Dues         int64         `json:"dues"`     // customers settling their accounts
	Vouchers     int64         `json:"vouchers"` // gift vouchers sold
	PayIns       int64         `json:"payIns"`
	PayOuts      int64         `json:"payOuts"` // negative
	ByMethod     []MethodTotal `json:"byMethod"`
	CashExpected int64         `json:"cashExpected"` // float + all cash movements
	Difference   *int64        `json:"difference"`   // counted − expected, once closed
	Movements    []ShiftMove   `json:"movements"`    // pay-ins and pay-outs
}

type ShiftMove struct {
	Kind      string    `json:"kind"`
	Amount    int64     `json:"amount"`
	Note      string    `json:"note"`
	CreatedAt time.Time `json:"createdAt"`
}

func (s *Service) report(ctx context.Context, shiftID string) (ShiftReport, error) {
	sh, err := s.shift(ctx, shiftID)
	if err != nil {
		return ShiftReport{}, err
	}
	r := ShiftReport{Shift: sh, ByMethod: []MethodTotal{}, Movements: []ShiftMove{}}
	rows, err := s.pool.Query(ctx, `SELECT kind, method, sum(amount), count(*) FROM shift_payments WHERE shift_id = $1
		GROUP BY kind, method ORDER BY kind, method`, shiftID)
	if err != nil {
		return r, err
	}
	cash := sh.OpeningFloat
	for rows.Next() {
		var kind, method string
		var amount int64
		var n int
		if err := rows.Scan(&kind, &method, &amount, &n); err != nil {
			rows.Close()
			return r, err
		}
		switch kind {
		case "sale":
			r.Sales += amount
		case "refund":
			r.Refunds += amount
		case "due":
			r.Dues += amount
		case "voucher":
			r.Vouchers += amount
		case "pay_in":
			r.PayIns += amount
		case "pay_out":
			r.PayOuts += amount
		}
		if method == "cash" {
			cash += amount
		}
		if kind == "sale" || kind == "refund" || kind == "due" || kind == "voucher" {
			found := false
			for i := range r.ByMethod {
				if r.ByMethod[i].Method == method {
					r.ByMethod[i].Amount += amount
					r.ByMethod[i].Count += n
					found = true
				}
			}
			if !found {
				r.ByMethod = append(r.ByMethod, MethodTotal{Method: method, Amount: amount, Count: n})
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return r, err
	}
	r.CashExpected = cash
	if sh.CountedCash != nil {
		d := *sh.CountedCash - cash
		r.Difference = &d
	}
	mrows, err := s.pool.Query(ctx, `SELECT kind, amount, note, created_at FROM shift_payments WHERE shift_id = $1 AND kind IN ('pay_in', 'pay_out') ORDER BY id`, shiftID)
	if err != nil {
		return r, err
	}
	defer mrows.Close()
	for mrows.Next() {
		var m ShiftMove
		if err := mrows.Scan(&m.Kind, &m.Amount, &m.Note, &m.CreatedAt); err != nil {
			return r, err
		}
		r.Movements = append(r.Movements, m)
	}
	return r, mrows.Err()
}

func (s *Service) ShiftReport(ctx context.Context, userID, storeID, shiftID string) (ShiftReport, error) {
	if _, err := s.shiftFor(ctx, userID, storeID, shiftID); err != nil {
		return ShiftReport{}, err
	}
	return s.report(ctx, shiftID)
}

type CloseShiftInput struct {
	CountedCash int64  `json:"countedCash"`
	Note        string `json:"note"`
}

// CloseShift ends a shift with the counted cash; the report then shows the difference. A short or over drawer
// is audited.
func (s *Service) CloseShift(ctx context.Context, userID, storeID, shiftID string, in CloseShiftInput) (ShiftReport, error) {
	sh, err := s.shiftFor(ctx, userID, storeID, shiftID)
	if err != nil {
		return ShiftReport{}, err
	}
	if sh.ClosedAt != nil {
		return ShiftReport{}, &apperr.Conflict{Field: "shift", Message: "this shift is already closed"}
	}
	if in.CountedCash < 0 {
		return ShiftReport{}, apperr.Invalidf("countedCash", "can't be negative")
	}
	r, err := s.report(ctx, sh.ID)
	if err != nil {
		return r, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE shifts SET closed_by = $2, closed_at = now(), counted_cash = $3, expected_cash = $4, note = $5
			WHERE id = $1 AND closed_at IS NULL`, sh.ID, userID, in.CountedCash, r.CashExpected, strings.TrimSpace(in.Note))
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return &apperr.Conflict{Field: "shift", Message: "this shift is already closed"}
		}
		if diff := in.CountedCash - r.CashExpected; diff != 0 {
			bid, err := s.StoreBusiness(ctx, storeID)
			if err != nil {
				return err
			}
			return s.Audit(ctx, tx, AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, Action: "shift.cash_difference",
				RefModule: "core", RefID: sh.ID, Amount: diff, Detail: strings.TrimSpace(in.Note)})
		}
		return nil
	})
	if err != nil {
		return ShiftReport{}, err
	}
	return s.report(ctx, sh.ID)
}

// Shifts lists a store's shifts, newest first: everyone's for managers, otherwise the caller's own.
func (s *Service) Shifts(ctx context.Context, userID, storeID string, limit, offset int) ([]Shift, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, storeID); err != nil {
		return nil, err
	}
	all, err := s.authz.Check(ctx, authz.User(userID), string(authz.CanApprove), authz.Store(storeID))
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+shiftCols+shiftFrom+` WHERE sh.store_id = $1 AND ($2 OR sh.opened_by = $3)
		ORDER BY sh.opened_at DESC LIMIT $4 OFFSET $5`, storeID, all, userID, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Shift{}
	for rows.Next() {
		sh, err := scanShift(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sh)
	}
	return out, rows.Err()
}
