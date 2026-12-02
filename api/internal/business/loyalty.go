package business

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
)

// Loyalty points. Customers earn points on what they spend and pay with them later (payment method "points").
// Modules call EarnPoints, RedeemPoints and RefundPoints inside the transaction that records the sale or refund.
// Earned points are lots that expire (LoyaltySettings.ExpiryDays); using points takes them from the oldest lot.

// PointsEntry says where a points change comes from.
type PointsEntry struct {
	StoreID   string
	UserID    string
	RefModule string // "retail", "restaurant"
	RefID     string // the sale/order (or refund) ID
	RefNo     string // its number, for the statement
	Note      string
	OrigRefID string // reversals: the sale whose points they undo (set by RefundPoints)
	undoes    string // reversals: "earn" or "redeem"
}

type PointsRecord struct {
	ID        int64      `json:"id"`
	StoreID   *string    `json:"storeId"`
	Kind      string     `json:"kind"` // earn, redeem, reverse, adjust, expire
	Points    int64      `json:"points"`
	Balance   int64      `json:"balance"`
	Amount    int64      `json:"amount"`
	ExpiresAt *time.Time `json:"expiresAt"`
	RefModule string     `json:"refModule"`
	RefID     string     `json:"refId"`
	RefNo     string     `json:"refNo"`
	Note      string     `json:"note"`
	CreatedAt time.Time  `json:"createdAt"`
}

// lockPoints locks the customer, expires lapsed lots and returns the balance.
func (s *Service) lockPoints(ctx context.Context, tx pgx.Tx, businessID, customerID string) (int64, error) {
	if !apperr.IsUUID(customerID) {
		return 0, apperr.Invalidf("customerId", "unknown customer")
	}
	var points int64
	err := tx.QueryRow(ctx, `SELECT points FROM customers WHERE id = $1 AND business_id = $2 FOR UPDATE`, customerID, businessID).Scan(&points)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, apperr.Invalidf("customerId", "unknown customer")
	}
	if err != nil {
		return 0, err
	}
	var lapsed int64
	if err := tx.QueryRow(ctx, `WITH lapsed AS (
			SELECT id, remaining FROM loyalty_ledger WHERE customer_id = $1 AND remaining > 0 AND expires_at <= now()),
		done AS (UPDATE loyalty_ledger l SET remaining = 0 FROM lapsed WHERE l.id = lapsed.id)
		SELECT COALESCE(sum(remaining), 0) FROM lapsed`, customerID).Scan(&lapsed); err != nil {
		return 0, err
	}
	if lapsed > 0 {
		return s.addPoints(ctx, tx, businessID, customerID, points, "expire", -lapsed, 0, nil, PointsEntry{Note: "Points expired"})
	}
	return points, nil
}

// addPoints writes a ledger entry and moves the customer's balance; positive earn/adjust/reverse entries are lots.
func (s *Service) addPoints(ctx context.Context, tx pgx.Tx, businessID, customerID string, balance int64, kind string, points, amount int64,
	expires *time.Time, e PointsEntry) (int64, error) {
	remaining := int64(0)
	if points > 0 {
		remaining = points
	}
	if _, err := tx.Exec(ctx, `INSERT INTO loyalty_ledger (business_id, customer_id, store_id, kind, points, balance, amount, remaining,
		expires_at, ref_module, ref_id, ref_no, note, created_by, orig_ref_id, undoes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
		businessID, customerID, nullable(e.StoreID), kind, points, balance+points, amount, remaining, expires, e.RefModule, e.RefID,
		e.RefNo, e.Note, nullable(e.UserID), e.OrigRefID, e.undoes); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(ctx, `UPDATE customers SET points = points + $2, updated_at = now() WHERE id = $1`, customerID, points); err != nil {
		return 0, err
	}
	return balance + points, nil
}

// usePoints takes n points from the oldest lots (n <= balance, checked by the caller).
func usePoints(ctx context.Context, tx pgx.Tx, customerID string, n int64) error {
	_, err := tx.Exec(ctx, `WITH lots AS (
			SELECT id, remaining, sum(remaining) OVER (ORDER BY id) - remaining AS before
			FROM loyalty_ledger WHERE customer_id = $1 AND remaining > 0)
		UPDATE loyalty_ledger l SET remaining = l.remaining - LEAST(lots.remaining, GREATEST($2 - lots.before, 0))
		FROM lots WHERE l.id = lots.id AND lots.before < $2`, customerID, n)
	return err
}

func (st LoyaltySettings) expiry() *time.Time {
	if st.ExpiryDays <= 0 {
		return nil
	}
	t := time.Now().AddDate(0, 0, st.ExpiryDays)
	return &t
}

// EarnPoints gives the customer points for spend (minor units: what they paid, without the part paid with points
// or vouchers) inside the module's transaction. Returns the points earned: 0 when loyalty is off or there is no
// customer.
func (s *Service) EarnPoints(ctx context.Context, tx pgx.Tx, businessID, customerID string, spend int64, e PointsEntry) (int64, error) {
	if customerID == "" || spend <= 0 {
		return 0, nil
	}
	g, err := s.growth(ctx, tx, businessID)
	if err != nil || !g.Loyalty.Enabled {
		return 0, err
	}
	points := spend / g.Loyalty.SpendPerPoint
	if points == 0 {
		return 0, nil
	}
	balance, err := s.lockPoints(ctx, tx, businessID, customerID)
	if err != nil {
		return 0, err
	}
	_, err = s.addPoints(ctx, tx, businessID, customerID, balance, "earn", points, spend, g.Loyalty.expiry(), e)
	return points, err
}

// RedeemPoints pays amount (minor units) with the customer's points, as payment method "points", inside the
// module's transaction. amount must be a whole number of points (LoyaltySettings.PointValue). Returns the points
// used. 422 when loyalty is off or the amount isn't whole points or under MinRedeem; 409 (field points) when the
// customer hasn't enough.
func (s *Service) RedeemPoints(ctx context.Context, tx pgx.Tx, businessID, customerID string, amount int64, e PointsEntry) (int64, error) {
	if customerID == "" {
		return 0, apperr.Invalidf("customerId", "paying with points needs the customer")
	}
	g, err := s.growth(ctx, tx, businessID)
	if err != nil {
		return 0, err
	}
	l := g.Loyalty
	if !l.Enabled {
		return 0, apperr.Invalidf("method", "loyalty points are off for this business")
	}
	if amount <= 0 || amount%l.PointValue != 0 {
		return 0, apperr.Invalidf("amount", "points pay in whole points")
	}
	points := amount / l.PointValue
	if points < l.MinRedeem {
		return 0, apperr.Invalidf("amount", "use at least the minimum number of points")
	}
	balance, err := s.lockPoints(ctx, tx, businessID, customerID)
	if err != nil {
		return 0, err
	}
	if points > balance {
		return 0, &apperr.Conflict{Field: "points", Message: "the customer hasn't enough points"}
	}
	if err := usePoints(ctx, tx, customerID, points); err != nil {
		return 0, err
	}
	_, err = s.addPoints(ctx, tx, businessID, customerID, balance, "redeem", -points, amount, nil, e)
	return points, err
}

// PointsRefund is a refund of (part of) a sale that earned or used points.
type PointsRefund struct {
	OrigRefID string // the sale's RefID used when earning/redeeming
	Spend     int64  // refunded spend: takes back that share of the points earned
	Redeemed  int64  // refunded money that had been paid with points: gives those points back
	PointsEntry
}

// RefundPoints undoes the points of a refunded share of a sale, in proportion to what was earned and redeemed
// on it (whatever the settings are now). Points already spent can't be taken back below zero.
func (s *Service) RefundPoints(ctx context.Context, tx pgx.Tx, businessID, customerID string, r PointsRefund) error {
	if customerID == "" || (r.Spend <= 0 && r.Redeemed <= 0) {
		return nil
	}
	var earned, earnSpend, redeemed, redeemAmount int64
	if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(points) FILTER (WHERE kind = 'earn'), 0), COALESCE(sum(amount) FILTER (WHERE kind = 'earn'), 0),
		COALESCE(-sum(points) FILTER (WHERE kind = 'redeem'), 0), COALESCE(sum(amount) FILTER (WHERE kind = 'redeem'), 0)
		FROM loyalty_ledger WHERE customer_id = $1 AND ref_module = $2 AND ref_id = $3`, customerID, r.RefModule, r.OrigRefID).
		Scan(&earned, &earnSpend, &redeemed, &redeemAmount); err != nil {
		return err
	}
	// What earlier refunds of the same sale already undid: taken (points < 0) for their spend, given back
	// (points > 0) for their redeemed money. amount holds −spend / −redeemed money.
	var takenBefore, spendBefore, givenBefore, redeemedBefore int64
	if err := tx.QueryRow(ctx, `SELECT COALESCE(-sum(points) FILTER (WHERE undoes = 'earn'), 0), COALESCE(-sum(amount) FILTER (WHERE undoes = 'earn'), 0),
		COALESCE(sum(points) FILTER (WHERE undoes = 'redeem'), 0), COALESCE(-sum(amount) FILTER (WHERE undoes = 'redeem'), 0)
		FROM loyalty_ledger WHERE customer_id = $1 AND kind = 'reverse' AND ref_module = $2 AND orig_ref_id = $3`,
		customerID, r.RefModule, r.OrigRefID).Scan(&takenBefore, &spendBefore, &givenBefore, &redeemedBefore); err != nil {
		return err
	}
	balance, err := s.lockPoints(ctx, tx, businessID, customerID)
	if err != nil {
		return err
	}
	r.PointsEntry.OrigRefID = r.OrigRefID
	if r.Redeemed > 0 && redeemAmount > 0 {
		back := max(redeemed*min(redeemedBefore+r.Redeemed, redeemAmount)/redeemAmount-givenBefore, 0)
		g, err := s.growth(ctx, tx, businessID)
		if err != nil {
			return err
		}
		var expires *time.Time
		if back > 0 {
			expires = g.Loyalty.expiry()
		}
		e := r.PointsEntry
		e.undoes = "redeem"
		if balance, err = s.addPoints(ctx, tx, businessID, customerID, balance, "reverse", back, -r.Redeemed, expires, e); err != nil {
			return err
		}
	}
	if r.Spend > 0 && earnSpend > 0 {
		take := max(min(earned*min(spendBefore+r.Spend, earnSpend)/earnSpend-takenBefore, balance), 0)
		if take > 0 {
			if err := usePoints(ctx, tx, customerID, take); err != nil {
				return err
			}
		}
		e := r.PointsEntry
		e.undoes = "earn"
		if _, err := s.addPoints(ctx, tx, businessID, customerID, balance, "reverse", -take, -r.Spend, nil, e); err != nil {
			return err
		}
	}
	return nil
}

// Points is a customer's points statement, newest first (lapsed points are expired first).
func (s *Service) Points(ctx context.Context, userID, businessID, customerID string, limit, offset int) (int64, []PointsRecord, error) {
	if _, err := s.GetCustomer(ctx, userID, businessID, customerID); err != nil {
		return 0, nil, err
	}
	var balance int64
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		balance, err = s.lockPoints(ctx, tx, businessID, customerID)
		return err
	})
	if err != nil {
		return 0, nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, store_id, kind, points, balance, amount, expires_at, ref_module, ref_id, ref_no, note, created_at
		FROM loyalty_ledger WHERE customer_id = $1 AND points <> 0 ORDER BY id DESC LIMIT $2 OFFSET $3`, customerID, limit, offset)
	if err != nil {
		return 0, nil, err
	}
	defer rows.Close()
	out := []PointsRecord{}
	for rows.Next() {
		var r PointsRecord
		if err := rows.Scan(&r.ID, &r.StoreID, &r.Kind, &r.Points, &r.Balance, &r.Amount, &r.ExpiresAt, &r.RefModule, &r.RefID, &r.RefNo,
			&r.Note, &r.CreatedAt); err != nil {
			return 0, nil, err
		}
		out = append(out, r)
	}
	return balance, out, rows.Err()
}

// AdjustPoints corrects a customer's points (owners/admins, audited). Points > 0 are a new lot.
func (s *Service) AdjustPoints(ctx context.Context, userID, businessID, customerID string, points int64, note string) (int64, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageCustomers, businessID); err != nil {
		return 0, err
	}
	note = strings.TrimSpace(note)
	if note == "" {
		return 0, apperr.Invalidf("note", "say why")
	}
	if points == 0 {
		return 0, apperr.Invalidf("points", "must not be zero")
	}
	var balance int64
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		if balance, err = s.lockPoints(ctx, tx, businessID, customerID); err != nil {
			if isInvalid(err, "customerId") {
				return apperr.ErrNotFound
			}
			return err
		}
		if balance+points < 0 {
			return apperr.Invalidf("points", "the customer has only "+itoa(balance)+" points")
		}
		var expires *time.Time
		if points > 0 {
			g, err := s.growth(ctx, tx, businessID)
			if err != nil {
				return err
			}
			expires = g.Loyalty.expiry()
		} else if err := usePoints(ctx, tx, customerID, -points); err != nil {
			return err
		}
		e := PointsEntry{UserID: userID, Note: note}
		if balance, err = s.addPoints(ctx, tx, businessID, customerID, balance, "adjust", points, 0, expires, e); err != nil {
			return err
		}
		return s.Audit(ctx, tx, AuditEntry{BusinessID: businessID, UserID: userID, Action: "customer.adjust_points",
			RefModule: "core", RefID: customerID, Amount: points, Detail: note})
	})
	return balance, err
}

func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b []byte
	for ; n > 0; n /= 10 {
		b = append([]byte{byte('0' + n%10)}, b...)
	}
	if neg {
		b = append([]byte{'-'}, b...)
	}
	return string(b)
}
