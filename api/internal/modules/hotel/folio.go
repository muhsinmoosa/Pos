package hotel

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/money"
)

// FolioEntry is one line of the guest's bill. Amounts are positive; Kind says which way they count.
type FolioEntry struct {
	ID          string    `json:"id"`
	Kind        string    `json:"kind"` // room | charge | payment | refund
	Description string    `json:"description"`
	Night       *string   `json:"night"` // room charges
	Amount      int64     `json:"amount"`
	Tax         int64     `json:"tax"`
	Method      *string   `json:"method"` // payments and refunds
	Reference   string    `json:"reference"`
	PostedBy    string    `json:"postedBy"`
	CreatedAt   time.Time `json:"createdAt"`
}

type Folio struct {
	Entries  []FolioEntry `json:"entries"`
	Charges  int64        `json:"charges"` // room nights + extras posted, incl. tax
	Tax      int64        `json:"tax"`
	Payments int64        `json:"payments"`
	Refunds  int64        `json:"refunds"`
	Balance  int64        `json:"balance"` // charges − payments + refunds; > 0 the guest owes
	// Nights of the stay not posted yet and what they will cost; DueAtCheckout = Balance + UnpostedRoomCharges
	// (for an on-time departure).
	UnpostedNights      int   `json:"unpostedNights"`
	UnpostedRoomCharges int64 `json:"unpostedRoomCharges"`
	DueAtCheckout       int64 `json:"dueAtCheckout"`
}

const balanceSQL = `SELECT COALESCE(sum(CASE WHEN kind = 'payment' THEN -amount ELSE amount END), 0)
	FROM hotel_folio_entries WHERE reservation_id = $1`

func (s *Service) folio(ctx context.Context, r Reservation) (Folio, error) {
	f := Folio{Entries: []FolioEntry{}}
	rows, err := s.pool.Query(ctx, `SELECT f.id, f.kind, f.description, f.night, f.amount, f.tax, f.method, f.reference,
		COALESCE(NULLIF(u.name, ''), u.email), f.created_at
		FROM hotel_folio_entries f JOIN users u ON u.id = f.posted_by
		WHERE f.reservation_id = $1 ORDER BY f.created_at, f.night NULLS LAST`, r.ID)
	if err != nil {
		return f, err
	}
	defer rows.Close()
	posted := map[string]bool{}
	for rows.Next() {
		var e FolioEntry
		var night *time.Time
		if err := rows.Scan(&e.ID, &e.Kind, &e.Description, &night, &e.Amount, &e.Tax, &e.Method, &e.Reference, &e.PostedBy, &e.CreatedAt); err != nil {
			return f, err
		}
		if night != nil {
			n := night.Format(dateLayout)
			e.Night = &n
			posted[n] = true
		}
		switch e.Kind {
		case "payment":
			f.Payments += e.Amount
		case "refund":
			f.Refunds += e.Amount
		default:
			f.Charges += e.Amount
			f.Tax += e.Tax
		}
		f.Entries = append(f.Entries, e)
	}
	if err := rows.Err(); err != nil {
		return f, err
	}
	f.Balance = f.Charges - f.Payments + f.Refunds
	if r.Status == "confirmed" || r.Status == "checked_in" {
		arrival, _ := time.Parse(dateLayout, r.Arrival)
		departure, _ := time.Parse(dateLayout, r.Departure)
		st, err := s.biz.Settings(ctx, s.pool, s.businessOf(ctx, r.StoreID))
		if err != nil {
			return f, err
		}
		_, total := money.Tax(r.Rate, r.TaxRateBps, st.PricesIncludeTax)
		for d := arrival; d.Before(departure); d = d.AddDate(0, 0, 1) {
			if !posted[d.Format(dateLayout)] {
				f.UnpostedNights++
				if r.Rate > 0 {
					f.UnpostedRoomCharges += total
				}
			}
		}
	}
	f.DueAtCheckout = f.Balance + f.UnpostedRoomCharges
	return f, nil
}

func (s *Service) businessOf(ctx context.Context, storeID string) string {
	id, _ := s.biz.StoreBusiness(ctx, storeID)
	return id
}

// postNights charges the room rate for every night in [from, to) not charged yet. Free stays (rate 0) post nothing.
func (s *Service) postNights(ctx context.Context, tx pgx.Tx, storeID, resID string, r lockedReservation, from, to time.Time, userID string) error {
	if r.rate == 0 {
		return nil
	}
	var includeTax bool
	if err := tx.QueryRow(ctx, `SELECT b.prices_include_tax FROM businesses b JOIN stores st ON st.business_id = b.id
		WHERE st.id = $1`, storeID).Scan(&includeTax); err != nil {
		return err
	}
	tax, total := money.Tax(r.rate, r.taxRate, includeTax)
	for d := from; d.Before(to); d = d.AddDate(0, 0, 1) {
		if _, err := tx.Exec(ctx, `INSERT INTO hotel_folio_entries (reservation_id, kind, description, night, amount, tax, posted_by)
			VALUES ($1, 'room', $2, $3, $4, $5, $6) ON CONFLICT (reservation_id, night) WHERE kind = 'room' DO NOTHING`,
			resID, "Room night "+d.Format(dateLayout), d, total, tax, userID); err != nil {
			return err
		}
	}
	return nil
}

type EntryInput struct {
	Kind        string `json:"kind"` // charge | payment | refund
	Description string `json:"description"`
	Amount      int64  `json:"amount"`     // charges: before tax unless the business's prices include tax
	TaxRateBps  int    `json:"taxRateBps"` // charges
	Method      string `json:"method"`     // payments and refunds: cash | card | upi | other
	Reference   string `json:"reference"`
}

var methods = map[string]bool{"cash": true, "card": true, "upi": true, "other": true}

// Post adds an extra charge (minibar, laundry, restaurant…), a payment, or a refund to a stay's bill. Charges only
// while in house; payments also before arrival (deposits); refunds only up to what the guest has overpaid.
func (s *Service) Post(ctx context.Context, userID, storeID, resID string, in EntryInput) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return Reservation{}, err
	}
	if !apperr.IsUUID(resID) {
		return Reservation{}, apperr.ErrNotFound
	}
	in.Description, in.Reference = strings.TrimSpace(in.Description), strings.TrimSpace(in.Reference)
	if in.Amount <= 0 {
		return Reservation{}, apperr.Invalidf("amount", "more than 0")
	}
	if utf8.RuneCountInString(in.Description) > 200 || utf8.RuneCountInString(in.Reference) > 100 {
		return Reservation{}, apperr.Invalidf("description", "too long")
	}
	switch in.Kind {
	case "charge":
		if in.Description == "" {
			return Reservation{}, apperr.Invalidf("description", "what is it for?")
		}
		if in.TaxRateBps < 0 || in.TaxRateBps > 10000 {
			return Reservation{}, apperr.Invalidf("taxRateBps", "0–10000 basis points")
		}
	case "payment", "refund":
		if !methods[in.Method] {
			return Reservation{}, apperr.Invalidf("method", "cash, card, upi or other")
		}
		if in.Description == "" {
			in.Description = strings.ToUpper(in.Method[:1]) + in.Method[1:] + " " + in.Kind
		}
	default:
		return Reservation{}, apperr.Invalidf("kind", "charge, payment or refund")
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		cur, err := s.lockReservation(ctx, tx, storeID, resID)
		if err != nil {
			return err
		}
		switch {
		case in.Kind == "charge" && cur.status != "checked_in":
			return apperr.Invalidf("kind", "charges go on in-house stays")
		case cur.status != "checked_in" && cur.status != "confirmed" && !(in.Kind == "refund" && cur.status == "cancelled"):
			return apperr.Invalidf("status", "this stay's bill is closed")
		}
		var amount, tax int64
		var method *string
		if in.Kind == "charge" {
			var includeTax bool
			if err := tx.QueryRow(ctx, `SELECT b.prices_include_tax FROM businesses b JOIN stores st ON st.business_id = b.id
				WHERE st.id = $1`, storeID).Scan(&includeTax); err != nil {
				return err
			}
			tax, amount = money.Tax(in.Amount, in.TaxRateBps, includeTax)
		} else {
			amount, method = in.Amount, &in.Method
		}
		if in.Kind == "refund" {
			var balance int64
			if err := tx.QueryRow(ctx, balanceSQL, resID).Scan(&balance); err != nil {
				return err
			}
			if amount > -balance {
				return apperr.Invalidf("amount", fmt.Sprintf("only %d has been overpaid", max(-balance, 0)))
			}
		}
		_, err = tx.Exec(ctx, `INSERT INTO hotel_folio_entries (reservation_id, kind, description, amount, tax, method, reference, posted_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, resID, in.Kind, in.Description, amount, tax, method, in.Reference, userID)
		return err
	})
	if err != nil {
		return Reservation{}, err
	}
	return s.reservation(ctx, storeID, resID, true)
}

// NightAuditResult: the night, room charges posted now, and confirmed stays due by then that haven't arrived
// (candidates for no-show).
type NightAuditResult struct {
	Night           string `json:"night"`
	Posted          int    `json:"posted"`
	PendingArrivals int    `json:"pendingArrivals"`
}

// NightAudit posts the room charge of one night (default: today in the property) for every in-house stay.
// Safe to run again: a night is charged once.
func (s *Service) NightAudit(ctx context.Context, userID, storeID, date string) (NightAuditResult, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return NightAuditResult{}, err
	}
	night, err := s.today(ctx, storeID)
	if err != nil {
		return NightAuditResult{}, err
	}
	if date != "" {
		if night, err = parseDate("date", date); err != nil {
			return NightAuditResult{}, err
		}
	}
	posted := 0
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id FROM hotel_reservations WHERE store_id = $1 AND status = 'checked_in'
			AND arrival <= $2 AND departure > $2 FOR UPDATE`, storeID, night)
		if err != nil {
			return err
		}
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		rows.Close()
		for _, id := range ids {
			cur, err := s.lockReservation(ctx, tx, storeID, id)
			if err != nil {
				return err
			}
			var before int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM hotel_folio_entries WHERE reservation_id = $1 AND kind = 'room'`, id).Scan(&before); err != nil {
				return err
			}
			if err := s.postNights(ctx, tx, storeID, id, cur, night, night.AddDate(0, 0, 1), userID); err != nil {
				return err
			}
			var after int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM hotel_folio_entries WHERE reservation_id = $1 AND kind = 'room'`, id).Scan(&after); err != nil {
				return err
			}
			posted += after - before
		}
		return nil
	})
	if err != nil {
		return NightAuditResult{}, err
	}
	res := NightAuditResult{Night: night.Format(dateLayout), Posted: posted}
	err = s.pool.QueryRow(ctx, `SELECT count(*) FROM hotel_reservations WHERE store_id = $1 AND status = 'confirmed' AND arrival <= $2`,
		storeID, night).Scan(&res.PendingArrivals)
	return res, err
}
