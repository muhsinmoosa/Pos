package hotel

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
)

// Live reservations hold a room (or a room of their type) for their nights.
const live = `('confirmed', 'checked_in')`

type RoomRef struct {
	ID     string `json:"id"`
	Number string `json:"number"`
}

type RoomTypeRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Code string `json:"code"`
}

type Reservation struct {
	ID             string      `json:"id"`
	StoreID        string      `json:"storeId"`
	Number         int64       `json:"number"`
	ConfirmationNo string      `json:"confirmationNo"` // property code + number, e.g. "BEACH-R00042"
	Status         string      `json:"status"`         // confirmed | checked_in | checked_out | cancelled | no_show
	Source         string      `json:"source"`
	Arrival        string      `json:"arrival"`   // YYYY-MM-DD
	Departure      string      `json:"departure"` // YYYY-MM-DD
	Nights         int         `json:"nights"`
	Adults         int         `json:"adults"`
	Children       int         `json:"children"`
	Rate           int64       `json:"rate"` // per night
	TaxRateBps     int         `json:"taxRateBps"`
	Notes          string      `json:"notes"`
	Guest          Guest       `json:"guest"`
	RoomType       RoomTypeRef `json:"roomType"`
	Room           *RoomRef    `json:"room"`
	Balance        int64       `json:"balance"` // charges posted so far − payments + refunds
	CheckedInAt    *time.Time  `json:"checkedInAt"`
	CheckedOutAt   *time.Time  `json:"checkedOutAt"`
	CancelledAt    *time.Time  `json:"cancelledAt"`
	CreatedAt      time.Time   `json:"createdAt"`
	Folio          *Folio      `json:"folio,omitempty"` // in single-reservation answers
}

const reservationSelect = `SELECT r.id, r.store_id, r.number, st.code, r.status, r.source, r.arrival, r.departure, r.adults,
	r.children, r.rate, r.tax_rate_bps, r.notes, ` + guestCols + `, t.id, t.name, t.code, rm.id, rm.number,
	r.checked_in_at, r.checked_out_at, r.cancelled_at, r.created_at,
	COALESCE((SELECT sum(CASE WHEN f.kind = 'payment' THEN -f.amount ELSE f.amount END) FROM hotel_folio_entries f
		WHERE f.reservation_id = r.id), 0)
	FROM hotel_reservations r
	JOIN stores st ON st.id = r.store_id
	JOIN hotel_guests g ON g.id = r.guest_id
	JOIN hotel_room_types t ON t.id = r.room_type_id
	LEFT JOIN hotel_rooms rm ON rm.id = r.room_id`

func scanReservation(row pgx.Row) (Reservation, error) {
	var r Reservation
	var code string
	var arrival, departure time.Time
	var roomID, roomNo *string
	g := &r.Guest
	err := row.Scan(&r.ID, &r.StoreID, &r.Number, &code, &r.Status, &r.Source, &arrival, &departure, &r.Adults,
		&r.Children, &r.Rate, &r.TaxRateBps, &r.Notes, &g.ID, &g.Name, &g.Phone, &g.Email, &g.IDType, &g.IDNumber,
		&g.Address, &g.Notes, &g.CreatedAt, &r.RoomType.ID, &r.RoomType.Name, &r.RoomType.Code, &roomID, &roomNo,
		&r.CheckedInAt, &r.CheckedOutAt, &r.CancelledAt, &r.CreatedAt, &r.Balance)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, apperr.ErrNotFound
	}
	if err != nil {
		return r, err
	}
	r.ConfirmationNo = fmt.Sprintf("%s-R%05d", code, r.Number)
	r.Arrival, r.Departure = arrival.Format(dateLayout), departure.Format(dateLayout)
	r.Nights = int(departure.Sub(arrival).Hours() / 24)
	if roomID != nil {
		r.Room = &RoomRef{ID: *roomID, Number: *roomNo}
	}
	return r, nil
}

type ReservationInput struct {
	GuestID    string      `json:"guestId"`
	Guest      *GuestInput `json:"guest"` // a new guest, when guestId is empty
	RoomTypeID string      `json:"roomTypeId"`
	RoomID     string      `json:"roomId"` // optional: assign a room now
	Arrival    string      `json:"arrival"`
	Departure  string      `json:"departure"`
	Adults     int         `json:"adults"`
	Children   int         `json:"children"`
	Rate       *int64      `json:"rate"` // per night; default the room type's base rate
	Source     string      `json:"source"`
	Notes      string      `json:"notes"`
}

var sources = map[string]bool{"walk_in": true, "phone": true, "email": true, "website": true, "ota": true, "other": true}

type stay struct {
	arrival, departure time.Time
}

func (in *ReservationInput) clean(today time.Time) (stay, error) {
	var st stay
	var err error
	if st.arrival, err = parseDate("arrival", in.Arrival); err != nil {
		return st, err
	}
	if st.departure, err = parseDate("departure", in.Departure); err != nil {
		return st, err
	}
	if !st.departure.After(st.arrival) {
		return st, apperr.Invalidf("departure", "after the arrival date")
	}
	if st.departure.Sub(st.arrival) > 365*24*time.Hour {
		return st, apperr.Invalidf("departure", "stays are at most a year")
	}
	if st.arrival.Before(today) {
		return st, apperr.Invalidf("arrival", "today or later")
	}
	if !apperr.IsUUID(in.RoomTypeID) {
		return st, apperr.Invalidf("roomTypeId", "choose a room type")
	}
	if in.RoomID != "" && !apperr.IsUUID(in.RoomID) {
		return st, apperr.Invalidf("roomId", "unknown room")
	}
	if in.Adults == 0 {
		in.Adults = 1
	}
	if in.Adults < 1 || in.Adults > 20 || in.Children < 0 || in.Children > 20 {
		return st, apperr.Invalidf("adults", "1–20 adults, 0–20 children")
	}
	if in.Rate != nil && *in.Rate < 0 {
		return st, apperr.Invalidf("rate", "0 or more")
	}
	if in.Source == "" {
		in.Source = "walk_in"
	}
	if !sources[in.Source] {
		return st, apperr.Invalidf("source", "walk_in, phone, email, website, ota or other")
	}
	if utf8.RuneCountInString(in.Notes) > 1000 {
		return st, apperr.Invalidf("notes", "too long")
	}
	if in.GuestID == "" {
		if in.Guest == nil {
			return st, apperr.Invalidf("guest", "choose a guest or enter one")
		}
		if err := in.Guest.clean("guest."); err != nil {
			return st, err
		}
	} else if !apperr.IsUUID(in.GuestID) {
		return st, apperr.Invalidf("guestId", "unknown guest")
	}
	return st, nil
}

// lockProperty serialises bookings in one property (availability is checked, then written, under this lock).
func lockProperty(ctx context.Context, tx pgx.Tx, storeID string) error {
	_, err := tx.Exec(ctx, `INSERT INTO hotel_settings (store_id) VALUES ($1) ON CONFLICT DO NOTHING`, storeID)
	if err == nil {
		_, err = tx.Exec(ctx, `SELECT 1 FROM hotel_settings WHERE store_id = $1 FOR UPDATE`, storeID)
	}
	return err
}

// free counts rooms of a type still free for every night of the stay (excluding one reservation, when moving it).
func free(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, storeID, roomTypeID string, st stay, exclude string) (int, error) {
	var n int
	err := q.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM hotel_rooms WHERE store_id = $1 AND room_type_id = $2 AND active AND NOT out_of_service)
		- (SELECT count(*) FROM hotel_reservations WHERE store_id = $1 AND room_type_id = $2 AND status IN `+live+`
			AND daterange(arrival, departure) && daterange($3, $4) AND id::text <> $5)`,
		storeID, roomTypeID, st.arrival, st.departure, exclude).Scan(&n)
	return n, err
}

// checkRoom: the room is in the property, in service, and (when given) of the expected type; returns its type.
func checkRoom(ctx context.Context, tx pgx.Tx, storeID, roomID string) (string, error) {
	var typeID string
	var oos bool
	err := tx.QueryRow(ctx, `SELECT room_type_id, out_of_service FROM hotel_rooms WHERE id = $1 AND store_id = $2 AND active`,
		roomID, storeID).Scan(&typeID, &oos)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", apperr.Invalidf("roomId", "unknown room")
	}
	if err != nil {
		return "", err
	}
	if oos {
		return "", apperr.Invalidf("roomId", "this room is out of service")
	}
	return typeID, nil
}

// bookingErr turns the double-booking constraint into a 409.
func bookingErr(err error) error {
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.ConstraintName == "hotel_reservations_no_double_booking" {
		return &apperr.Conflict{Field: "roomId", Message: "this room is booked for some of these nights"}
	}
	return err
}

// CreateReservation books a stay if a room of the type is free for every night (and the given room, if any).
func (s *Service) CreateReservation(ctx context.Context, userID, storeID string, in ReservationInput) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return Reservation{}, err
	}
	today, err := s.today(ctx, storeID)
	if err != nil {
		return Reservation{}, err
	}
	st, err := in.clean(today)
	if err != nil {
		return Reservation{}, err
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Reservation{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := lockProperty(ctx, tx, storeID); err != nil {
			return err
		}
		var t RoomType
		t, err := scanRoomType(tx.QueryRow(ctx, `SELECT `+roomTypeCols+` FROM hotel_room_types WHERE id = $1 AND business_id = $2 AND active`,
			in.RoomTypeID, businessID))
		if errors.Is(err, apperr.ErrNotFound) {
			return apperr.Invalidf("roomTypeId", "unknown room type")
		}
		if err != nil {
			return err
		}
		if in.Adults > t.MaxAdults || in.Children > t.MaxChildren {
			return apperr.Invalidf("adults", fmt.Sprintf("a %s takes %d adults and %d children", t.Name, t.MaxAdults, t.MaxChildren))
		}
		if in.RoomID != "" {
			typeID, err := checkRoom(ctx, tx, storeID, in.RoomID)
			if err != nil {
				return err
			}
			if typeID != t.ID {
				return apperr.Invalidf("roomId", "this room is not a "+t.Name)
			}
		}
		n, err := free(ctx, tx, storeID, t.ID, st, "")
		if err != nil {
			return err
		}
		if n <= 0 {
			return &apperr.Conflict{Field: "roomTypeId", Message: "no " + t.Name + " is free for all of these nights"}
		}
		guestID := in.GuestID
		if guestID == "" {
			if guestID, err = createGuest(ctx, tx, businessID, *in.Guest); err != nil {
				return err
			}
		} else {
			var ok bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM hotel_guests WHERE id = $1 AND business_id = $2)`,
				guestID, businessID).Scan(&ok); err != nil {
				return err
			}
			if !ok {
				return apperr.Invalidf("guestId", "unknown guest")
			}
		}
		rate := t.BaseRate
		if in.Rate != nil {
			rate = *in.Rate
		}
		var roomID *string
		if in.RoomID != "" {
			roomID = &in.RoomID
		}
		return tx.QueryRow(ctx, `WITH n AS (UPDATE hotel_settings SET next_reservation_no = next_reservation_no + 1
				WHERE store_id = $1 RETURNING next_reservation_no - 1 AS no)
			INSERT INTO hotel_reservations (business_id, store_id, number, guest_id, room_type_id, room_id, arrival, departure,
				adults, children, rate, tax_rate_bps, source, notes, created_by)
			SELECT $2, $1, n.no, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14 FROM n RETURNING id`,
			storeID, businessID, guestID, t.ID, roomID, st.arrival, st.departure, in.Adults, in.Children, rate,
			t.TaxRateBps, in.Source, strings.TrimSpace(in.Notes), userID).Scan(&id)
	})
	if err != nil {
		return Reservation{}, bookingErr(err)
	}
	return s.reservation(ctx, storeID, id, true)
}

// Reservation returns one reservation with its folio.
func (s *Service) Reservation(ctx context.Context, userID, storeID, id string) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return Reservation{}, err
	}
	if !apperr.IsUUID(id) {
		return Reservation{}, apperr.ErrNotFound
	}
	return s.reservation(ctx, storeID, id, true)
}

func (s *Service) reservation(ctx context.Context, storeID, id string, withFolio bool) (Reservation, error) {
	r, err := scanReservation(s.pool.QueryRow(ctx, reservationSelect+` WHERE r.id = $1 AND r.store_id = $2`, id, storeID))
	if err != nil || !withFolio {
		return r, err
	}
	f, err := s.folio(ctx, r)
	if err != nil {
		return r, err
	}
	r.Folio = &f
	return r, nil
}

type ListQuery struct {
	Status   string // one status, or "" for all
	Date     string // in house on this night (arrival <= date < departure)
	Arriving string // arrival on this date
	Leaving  string // departure on this date
	Q        string // guest name, phone, or confirmation number
	Limit    int
	Offset   int
}

// Reservations lists a property's reservations (arrivals: Arriving=today&Status=confirmed; in house:
// Status=checked_in).
func (s *Service) Reservations(ctx context.Context, userID, storeID string, q ListQuery) ([]Reservation, int, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return nil, 0, err
	}
	args := []any{storeID}
	where := ` WHERE r.store_id = $1`
	add := func(cond string, v any) {
		args = append(args, v)
		where += " AND " + strings.ReplaceAll(cond, "$?", "$"+strconv.Itoa(len(args)))
	}
	if q.Status != "" {
		add(`r.status = $?`, q.Status)
	}
	for _, d := range []struct{ field, v, cond string }{
		{"date", q.Date, `r.arrival <= $? AND r.departure > $?`},
		{"arriving", q.Arriving, `r.arrival = $?`},
		// Departures: guests leaving (or who left) that day, not stays that never happened.
		{"leaving", q.Leaving, `r.departure = $? AND r.status IN ('confirmed', 'checked_in', 'checked_out')`},
	} {
		if d.v == "" {
			continue
		}
		t, err := parseDate(d.field, d.v)
		if err != nil {
			return nil, 0, err
		}
		add(d.cond, t)
	}
	if t := strings.TrimSpace(q.Q); t != "" {
		add(`(lower(g.name) LIKE $? OR g.phone LIKE $? OR lower(st.code || '-r' || lpad(r.number::text, 5, '0')) LIKE $?)`,
			"%"+strings.ToLower(t)+"%")
	}
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM hotel_reservations r JOIN stores st ON st.id = r.store_id
		JOIN hotel_guests g ON g.id = r.guest_id`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, reservationSelect+where+fmt.Sprintf(` ORDER BY r.arrival, r.number LIMIT $%d OFFSET $%d`,
		len(args)-1, len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []Reservation{}
	for rows.Next() {
		r, err := scanReservation(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, r)
	}
	return out, total, rows.Err()
}

// UpdateInput changes a booked (not yet arrived) stay, or extends/shortens an in-house one (departure only).
type UpdateInput struct {
	RoomTypeID string `json:"roomTypeId"`
	Arrival    string `json:"arrival"`
	Departure  string `json:"departure"`
	Adults     int    `json:"adults"`
	Children   int    `json:"children"`
	Rate       int64  `json:"rate"`
	Notes      string `json:"notes"`
}

func (s *Service) UpdateReservation(ctx context.Context, userID, storeID, id string, in UpdateInput) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return Reservation{}, err
	}
	if !apperr.IsUUID(id) {
		return Reservation{}, apperr.ErrNotFound
	}
	today, err := s.today(ctx, storeID)
	if err != nil {
		return Reservation{}, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := lockProperty(ctx, tx, storeID); err != nil {
			return err
		}
		cur, err := s.lockReservation(ctx, tx, storeID, id)
		if err != nil {
			return err
		}
		if cur.status != "confirmed" && cur.status != "checked_in" {
			return apperr.Invalidf("status", "only upcoming or in-house stays can change")
		}
		st := stay{arrival: cur.arrival}
		if st.departure, err = parseDate("departure", in.Departure); err != nil {
			return err
		}
		typeID := cur.roomTypeID
		if cur.status == "confirmed" {
			if st.arrival, err = parseDate("arrival", in.Arrival); err != nil {
				return err
			}
			if st.arrival.Before(today) {
				return apperr.Invalidf("arrival", "today or later")
			}
			if apperr.IsUUID(in.RoomTypeID) {
				typeID = in.RoomTypeID
			}
		} else if in.Arrival != "" && in.Arrival != cur.arrival.Format(dateLayout) {
			return apperr.Invalidf("arrival", "the guest has checked in; only the departure can change")
		}
		if !st.departure.After(st.arrival) {
			return apperr.Invalidf("departure", "after the arrival date")
		}
		if cur.status == "checked_in" && st.departure.Before(today) {
			return apperr.Invalidf("departure", "today or later")
		}
		if in.Adults < 1 || in.Adults > 20 || in.Children < 0 || in.Children > 20 || in.Rate < 0 {
			return apperr.Invalidf("adults", "1–20 adults, 0–20 children, rate 0 or more")
		}
		var taxRate, maxA, maxC int
		if err := tx.QueryRow(ctx, `SELECT t.tax_rate_bps, t.max_adults, t.max_children FROM hotel_room_types t JOIN stores st
			ON st.business_id = t.business_id WHERE t.id = $1 AND st.id = $2`, typeID, storeID).Scan(&taxRate, &maxA, &maxC); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.Invalidf("roomTypeId", "unknown room type")
			}
			return err
		}
		if in.Adults > maxA || in.Children > maxC {
			return apperr.Invalidf("adults", fmt.Sprintf("this room type takes %d adults and %d children", maxA, maxC))
		}
		n, err := free(ctx, tx, storeID, typeID, st, id)
		if err != nil {
			return err
		}
		if n <= 0 {
			return &apperr.Conflict{Field: "departure", Message: "no room of this type is free for all of these nights"}
		}
		roomID := cur.roomID
		if typeID != cur.roomTypeID {
			roomID = nil // the assigned room was of the old type
		}
		_, err = tx.Exec(ctx, `UPDATE hotel_reservations SET room_type_id = $3, room_id = $4, arrival = $5, departure = $6,
			adults = $7, children = $8, rate = $9, tax_rate_bps = $10, notes = $11, updated_at = now()
			WHERE id = $1 AND store_id = $2`, id, storeID, typeID, roomID, st.arrival, st.departure, in.Adults, in.Children,
			in.Rate, taxRate, strings.TrimSpace(in.Notes))
		return err
	})
	if err != nil {
		return Reservation{}, bookingErr(err)
	}
	return s.reservation(ctx, storeID, id, true)
}

type lockedReservation struct {
	status             string
	roomTypeID         string
	roomID             *string
	arrival, departure time.Time
	rate               int64
	taxRate            int
}

func (s *Service) lockReservation(ctx context.Context, tx pgx.Tx, storeID, id string) (lockedReservation, error) {
	var r lockedReservation
	err := tx.QueryRow(ctx, `SELECT status, room_type_id, room_id, arrival, departure, rate, tax_rate_bps
		FROM hotel_reservations WHERE id = $1 AND store_id = $2 FOR UPDATE`, id, storeID).
		Scan(&r.status, &r.roomTypeID, &r.roomID, &r.arrival, &r.departure, &r.rate, &r.taxRate)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, apperr.ErrNotFound
	}
	return r, err
}

// AssignRoom puts a booked or in-house stay in a room (a room move when in house). A room of another type moves
// the booking to that type (upgrade at the same rate).
func (s *Service) AssignRoom(ctx context.Context, userID, storeID, id, roomID string) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return Reservation{}, err
	}
	if !apperr.IsUUID(id) {
		return Reservation{}, apperr.ErrNotFound
	}
	if !apperr.IsUUID(roomID) {
		return Reservation{}, apperr.Invalidf("roomId", "unknown room")
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := lockProperty(ctx, tx, storeID); err != nil {
			return err
		}
		cur, err := s.lockReservation(ctx, tx, storeID, id)
		if err != nil {
			return err
		}
		if cur.status != "confirmed" && cur.status != "checked_in" {
			return apperr.Invalidf("status", "only upcoming or in-house stays get rooms")
		}
		typeID, err := checkRoom(ctx, tx, storeID, roomID)
		if err != nil {
			return err
		}
		if typeID != cur.roomTypeID {
			n, err := free(ctx, tx, storeID, typeID, stay{cur.arrival, cur.departure}, id)
			if err != nil {
				return err
			}
			if n <= 0 {
				return &apperr.Conflict{Field: "roomId", Message: "rooms of that type are fully booked for these nights"}
			}
		}
		_, err = tx.Exec(ctx, `UPDATE hotel_reservations SET room_id = $3, room_type_id = $4, updated_at = now()
			WHERE id = $1 AND store_id = $2`, id, storeID, roomID, typeID)
		if err != nil {
			return err
		}
		if cur.status == "checked_in" && cur.roomID != nil && *cur.roomID != roomID {
			_, err = tx.Exec(ctx, `UPDATE hotel_rooms SET housekeeping = 'dirty', updated_at = now() WHERE id = $1`, *cur.roomID)
		}
		return err
	})
	if err != nil {
		return Reservation{}, bookingErr(err)
	}
	return s.reservation(ctx, storeID, id, true)
}

// CheckIn: a confirmed stay arriving today (or late), into its room (roomID, or the one assigned).
func (s *Service) CheckIn(ctx context.Context, userID, storeID, id, roomID string) (Reservation, error) {
	if roomID != "" {
		if _, err := s.AssignRoom(ctx, userID, storeID, id, roomID); err != nil {
			return Reservation{}, err
		}
	} else if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return Reservation{}, err
	}
	if !apperr.IsUUID(id) {
		return Reservation{}, apperr.ErrNotFound
	}
	today, err := s.today(ctx, storeID)
	if err != nil {
		return Reservation{}, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		cur, err := s.lockReservation(ctx, tx, storeID, id)
		if err != nil {
			return err
		}
		if cur.status != "confirmed" {
			return apperr.Invalidf("status", "only confirmed stays check in")
		}
		if cur.arrival.After(today) {
			return apperr.Invalidf("arrival", "arrives on "+cur.arrival.Format(dateLayout)+": change the dates to check in early")
		}
		if !cur.departure.After(today) {
			return apperr.Invalidf("departure", "the stay is over; change the departure first")
		}
		if cur.roomID == nil {
			return apperr.Invalidf("roomId", "assign a room first")
		}
		if _, err := checkRoom(ctx, tx, storeID, *cur.roomID); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE hotel_reservations SET status = 'checked_in', checked_in_at = now(), updated_at = now()
			WHERE id = $1`, id)
		return err
	})
	if err != nil {
		return Reservation{}, err
	}
	return s.reservation(ctx, storeID, id, true)
}

// CheckOut: posts the remaining room nights (a guest leaving early is charged up to today), requires a settled
// bill, frees the room and marks it dirty.
func (s *Service) CheckOut(ctx context.Context, userID, storeID, id string) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return Reservation{}, err
	}
	if !apperr.IsUUID(id) {
		return Reservation{}, apperr.ErrNotFound
	}
	today, err := s.today(ctx, storeID)
	if err != nil {
		return Reservation{}, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		cur, err := s.lockReservation(ctx, tx, storeID, id)
		if err != nil {
			return err
		}
		if cur.status != "checked_in" {
			return apperr.Invalidf("status", "only in-house guests check out")
		}
		departure := cur.departure
		if today.Before(departure) { // leaving early: the stay ends today (at least one night)
			departure = today
			if !departure.After(cur.arrival) {
				departure = cur.arrival.AddDate(0, 0, 1)
			}
		}
		if err := s.postNights(ctx, tx, storeID, id, cur, cur.arrival, departure, userID); err != nil {
			return err
		}
		var balance int64
		if err := tx.QueryRow(ctx, balanceSQL, id).Scan(&balance); err != nil {
			return err
		}
		if balance != 0 {
			// amount: what the guest owes (> 0) or has overpaid (< 0), in minor units.
			msg := "the guest still owes money: take a payment first"
			if balance < 0 {
				msg = "the guest has overpaid: refund the difference first"
			}
			return &apperr.Invalid{Field: "balance", Message: msg, Amount: &balance}
		}
		if _, err := tx.Exec(ctx, `UPDATE hotel_reservations SET status = 'checked_out', departure = $2, checked_out_at = now(),
			updated_at = now() WHERE id = $1`, id, departure); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE hotel_rooms SET housekeeping = 'dirty', updated_at = now() WHERE id = $1`, *cur.roomID)
		return err
	})
	if err != nil {
		return Reservation{}, err
	}
	return s.reservation(ctx, storeID, id, true)
}

// Cancel (before arrival) or mark a no-show (on or after the arrival date). Either releases the room.
func (s *Service) Cancel(ctx context.Context, userID, storeID, id string, noShow bool) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return Reservation{}, err
	}
	if !apperr.IsUUID(id) {
		return Reservation{}, apperr.ErrNotFound
	}
	today, err := s.today(ctx, storeID)
	if err != nil {
		return Reservation{}, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		cur, err := s.lockReservation(ctx, tx, storeID, id)
		if err != nil {
			return err
		}
		if cur.status != "confirmed" {
			return apperr.Invalidf("status", "only confirmed stays can be cancelled")
		}
		status := "cancelled"
		if noShow {
			if cur.arrival.After(today) {
				return apperr.Invalidf("arrival", "not due yet: cancel instead")
			}
			status = "no_show"
		}
		_, err = tx.Exec(ctx, `UPDATE hotel_reservations SET status = $2, cancelled_at = now(), updated_at = now() WHERE id = $1`, id, status)
		return err
	})
	if err != nil {
		return Reservation{}, err
	}
	return s.reservation(ctx, storeID, id, true)
}

// Availability: for each room type, rooms free on every night of [from, to).
type TypeAvailability struct {
	RoomType RoomType `json:"roomType"`
	Rooms    int      `json:"rooms"` // in service
	Free     int      `json:"free"`
}

func (s *Service) Availability(ctx context.Context, userID, storeID, from, to string) ([]TypeAvailability, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return nil, err
	}
	var st stay
	var err error
	if st.arrival, err = parseDate("from", from); err != nil {
		return nil, err
	}
	if st.departure, err = parseDate("to", to); err != nil {
		return nil, err
	}
	if !st.departure.After(st.arrival) {
		return nil, apperr.Invalidf("to", "after from")
	}
	rows, err := s.pool.Query(ctx, `SELECT `+roomTypeColsT+`,
		(SELECT count(*) FROM hotel_rooms r WHERE r.store_id = st.id AND r.room_type_id = t.id AND r.active AND NOT r.out_of_service)
		FROM hotel_room_types t JOIN stores st ON st.business_id = t.business_id
		WHERE st.id = $1 AND t.active ORDER BY t.base_rate, t.name`, storeID)
	if err != nil {
		return nil, err
	}
	var out []TypeAvailability
	for rows.Next() {
		var a TypeAvailability
		t := &a.RoomType
		if err := rows.Scan(&t.ID, &t.BusinessID, &t.Name, &t.Code, &t.BaseRate, &t.MaxAdults, &t.MaxChildren, &t.TaxRateBps,
			&t.Description, &t.Active, &t.CreatedAt, &t.UpdatedAt, &a.Rooms); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, a)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		if out[i].Free, err = free(ctx, s.pool, storeID, out[i].RoomType.ID, st, ""); err != nil {
			return nil, err
		}
		out[i].Free = max(out[i].Free, 0)
	}
	if out == nil {
		out = []TypeAvailability{}
	}
	return out, nil
}

const roomTypeColsT = `t.id, t.business_id, t.name, t.code, t.base_rate, t.max_adults, t.max_children, t.tax_rate_bps,
	t.description, t.active, t.created_at, t.updated_at`

// Board is the property at a glance for one night: every room, who is in it, who arrives or leaves.
type BoardRoom struct {
	Room      Room         `json:"room"`
	Occupant  *Reservation `json:"occupant"`  // checked in for this night
	Arriving  *Reservation `json:"arriving"`  // confirmed, arriving that day, assigned to this room
	Departing bool         `json:"departing"` // the occupant leaves that day
}

func (s *Service) Board(ctx context.Context, userID, storeID, date string) ([]BoardRoom, error) {
	if err := s.biz.RequireStore(ctx, userID, CanHousekeep, storeID); err != nil {
		return nil, err
	}
	day, err := s.today(ctx, storeID)
	if err != nil {
		return nil, err
	}
	if date != "" {
		if day, err = parseDate("date", date); err != nil {
			return nil, err
		}
	}
	rows, err := s.pool.Query(ctx, roomSelect+` WHERE r.store_id = $1 AND r.active ORDER BY r.floor, length(r.number), r.number`, storeID)
	if err != nil {
		return nil, err
	}
	out := []BoardRoom{}
	idx := map[string]int{}
	for rows.Next() {
		room, err := scanRoom(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		idx[room.ID] = len(out)
		out = append(out, BoardRoom{Room: room})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// In house that night (or leaving that morning), and confirmed arrivals of the day.
	rs, err := s.pool.Query(ctx, reservationSelect+` WHERE r.store_id = $1 AND r.room_id IS NOT NULL AND (
		(r.status = 'checked_in' AND r.arrival <= $2 AND r.departure >= $2) OR (r.status = 'confirmed' AND r.arrival = $2))`,
		storeID, day)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	for rs.Next() {
		r, err := scanReservation(rs)
		if err != nil {
			return nil, err
		}
		i, ok := idx[r.Room.ID]
		if !ok {
			continue
		}
		res := r
		if r.Status == "checked_in" {
			out[i].Occupant = &res
			out[i].Departing = r.Departure == day.Format(dateLayout)
		} else {
			out[i].Arriving = &res
		}
	}
	return out, rs.Err()
}
