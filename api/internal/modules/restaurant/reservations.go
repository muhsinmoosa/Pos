package restaurant

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
)

// Reservations (a table booked for a time) and the waitlist (walk-ins waiting, with the wait quoted to them).
// Seating either opens a dine-in order on the table.

type Reservation struct {
	ID          string     `json:"id"`
	Kind        string     `json:"kind"` // reservation | waitlist
	Name        string     `json:"name"`
	Phone       string     `json:"phone"`
	PartySize   int        `json:"partySize"`
	ReservedFor *time.Time `json:"reservedFor"` // reservations
	QuotedWait  *int       `json:"quotedWait"`  // waitlist: minutes quoted
	TableID     *string    `json:"tableId"`
	TableName   *string    `json:"tableName"`
	Status      string     `json:"status"` // booked | waiting | seated | cancelled | no_show
	Notes       string     `json:"notes"`
	OrderID     *string    `json:"orderId"`
	SeatedAt    *time.Time `json:"seatedAt"`
	CreatedAt   time.Time  `json:"createdAt"`
	// Waiting is how long a waitlist party has waited so far, in minutes.
	Waiting int `json:"waiting"`
}

const reservationSelect = `SELECT r.id, r.kind, r.name, r.phone, r.party_size, r.reserved_for, r.quoted_wait, r.table_id, t.name,
	r.status, r.notes, r.order_id, r.seated_at, r.created_at
	FROM restaurant_reservations r LEFT JOIN restaurant_tables t ON t.id = r.table_id`

func (s *Service) scanReservation(row pgx.Row) (Reservation, error) {
	var r Reservation
	err := row.Scan(&r.ID, &r.Kind, &r.Name, &r.Phone, &r.PartySize, &r.ReservedFor, &r.QuotedWait, &r.TableID, &r.TableName,
		&r.Status, &r.Notes, &r.OrderID, &r.SeatedAt, &r.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, apperr.ErrNotFound
	}
	if r.Status == "waiting" {
		r.Waiting = int(s.now().Sub(r.CreatedAt).Minutes())
	}
	return r, err
}

// Reservations lists an outlet's day: reservations for that date and the waitlist of that day (date "" = today).
// Active only leaves out the seated, cancelled and no-shows.
func (s *Service) Reservations(ctx context.Context, userID, storeID, date string, activeOnly bool) ([]Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return nil, err
	}
	from, to, _, err := s.day(ctx, storeID, date)
	if err != nil {
		return nil, err
	}
	q := reservationSelect + ` WHERE r.store_id = $1 AND COALESCE(r.reserved_for, r.created_at) >= $2
		AND COALESCE(r.reserved_for, r.created_at) < $3`
	if activeOnly {
		q += ` AND r.status IN ('booked', 'waiting')`
	}
	rows, err := s.pool.Query(ctx, q+` ORDER BY COALESCE(r.reserved_for, r.created_at)`, storeID, from, to)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Reservation, error) { return s.scanReservation(r) })
}

type ReservationInput struct {
	Kind        string     `json:"kind"`
	Name        string     `json:"name"`
	Phone       string     `json:"phone"`
	PartySize   int        `json:"partySize"`
	ReservedFor *time.Time `json:"reservedFor"`
	QuotedWait  *int       `json:"quotedWait"`
	TableID     string     `json:"tableId"`
	Notes       string     `json:"notes"`
	Status      string     `json:"status"` // updates: booked, waiting, cancelled, no_show
}

func (in *ReservationInput) clean(kind string) error {
	var err error
	if in.Name, err = cleanText("name", in.Name, 120); err != nil {
		return err
	}
	if in.Name == "" {
		return apperr.Invalidf("name", "who is it for?")
	}
	if in.Phone, err = cleanText("phone", in.Phone, 40); err != nil {
		return err
	}
	if in.Notes, err = cleanText("notes", in.Notes, 500); err != nil {
		return err
	}
	if in.PartySize < 1 || in.PartySize > 200 {
		return apperr.Invalidf("partySize", "1–200")
	}
	switch kind {
	case "reservation":
		if in.ReservedFor == nil {
			return apperr.Invalidf("reservedFor", "when?")
		}
		in.QuotedWait = nil
	case "waitlist":
		in.ReservedFor = nil
		if in.QuotedWait != nil && (*in.QuotedWait < 0 || *in.QuotedWait > 600) {
			return apperr.Invalidf("quotedWait", "0–600 minutes")
		}
	default:
		return apperr.Invalidf("kind", "reservation or waitlist")
	}
	if in.TableID != "" && !apperr.IsUUID(in.TableID) {
		return apperr.Invalidf("tableId", "unknown table")
	}
	return nil
}

func (s *Service) reservation(ctx context.Context, storeID, id string) (Reservation, error) {
	return s.scanReservation(s.pool.QueryRow(ctx, reservationSelect+` WHERE r.id = $1 AND r.store_id = $2`, id, storeID))
}

func nullUUID(id string) *string {
	if id == "" {
		return nil
	}
	v := strings.ToLower(id)
	return &v
}

// CreateReservation books a table for a time, or puts a walk-in party on the waitlist.
func (s *Service) CreateReservation(ctx context.Context, userID, storeID string, in ReservationInput) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Reservation{}, err
	}
	if err := in.clean(in.Kind); err != nil {
		return Reservation{}, err
	}
	status := "booked"
	if in.Kind == "waitlist" {
		status = "waiting"
	}
	var id string
	err := s.pool.QueryRow(ctx, `INSERT INTO restaurant_reservations (store_id, kind, name, phone, party_size, reserved_for, quoted_wait,
		table_id, status, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
		storeID, in.Kind, in.Name, in.Phone, in.PartySize, in.ReservedFor, in.QuotedWait, nullUUID(in.TableID), status, in.Notes, userID).Scan(&id)
	if fkErr(err) {
		return Reservation{}, apperr.Invalidf("tableId", "unknown table")
	}
	if err != nil {
		return Reservation{}, err
	}
	return s.reservation(ctx, storeID, id)
}

func fkErr(err error) bool {
	var e interface{ SQLState() string }
	return errors.As(err, &e) && e.SQLState() == "23503"
}

// UpdateReservation edits a booking or waitlist entry, or cancels it / marks a no-show (status).
func (s *Service) UpdateReservation(ctx context.Context, userID, storeID, id string, in ReservationInput) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Reservation{}, err
	}
	if !apperr.IsUUID(id) {
		return Reservation{}, apperr.ErrNotFound
	}
	cur, err := s.reservation(ctx, storeID, id)
	if err != nil {
		return Reservation{}, err
	}
	if cur.Status == "seated" {
		return Reservation{}, apperr.Invalidf("status", "this party is seated")
	}
	if err := in.clean(cur.Kind); err != nil {
		return Reservation{}, err
	}
	if in.Status == "" {
		in.Status = cur.Status
	}
	allowed := map[string]bool{"cancelled": true, "no_show": true, "booked": cur.Kind == "reservation", "waiting": cur.Kind == "waitlist"}
	if !allowed[in.Status] {
		return Reservation{}, apperr.Invalidf("status", "booked/waiting, cancelled or no_show (seat them to seat them)")
	}
	_, err = s.pool.Exec(ctx, `UPDATE restaurant_reservations SET name = $3, phone = $4, party_size = $5, reserved_for = $6, quoted_wait = $7,
		table_id = $8, status = $9, notes = $10, updated_at = now() WHERE id = $1 AND store_id = $2`,
		id, storeID, in.Name, in.Phone, in.PartySize, in.ReservedFor, in.QuotedWait, nullUUID(in.TableID), in.Status, in.Notes)
	if fkErr(err) {
		return Reservation{}, apperr.Invalidf("tableId", "unknown table")
	}
	if err != nil {
		return Reservation{}, err
	}
	return s.reservation(ctx, storeID, id)
}

type SeatInput struct {
	TableID string `json:"tableId"` // "" = the reserved table
}

// Seat seats a party: a dine-in order opens on the table (covers = party size) and the entry is seated.
func (s *Service) Seat(ctx context.Context, userID, storeID, id string, in SeatInput) (Reservation, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Reservation{}, err
	}
	if !apperr.IsUUID(id) {
		return Reservation{}, apperr.ErrNotFound
	}
	r, err := s.reservation(ctx, storeID, id)
	if err != nil {
		return Reservation{}, err
	}
	if r.Status != "booked" && r.Status != "waiting" {
		return Reservation{}, apperr.Invalidf("status", "only booked or waiting parties are seated")
	}
	table := in.TableID
	if table == "" && r.TableID != nil {
		table = *r.TableID
	}
	if table == "" {
		return Reservation{}, apperr.Invalidf("tableId", "choose a table")
	}
	orderID := uuid.NewString()
	if _, err := s.CreateOrder(ctx, userID, storeID, OrderInput{ID: orderID, Type: "dine_in", TableID: table, Covers: min(r.PartySize, 200),
		Customer: Customer{Name: r.Name, Phone: r.Phone}, Note: r.Notes}); err != nil {
		return Reservation{}, err
	}
	tag, err := s.pool.Exec(ctx, `UPDATE restaurant_reservations SET status = 'seated', table_id = $3, order_id = $4, seated_at = now(),
		updated_at = now() WHERE id = $1 AND store_id = $2 AND status IN ('booked', 'waiting')`, id, storeID, strings.ToLower(table), orderID)
	if err != nil {
		return Reservation{}, err
	}
	if tag.RowsAffected() == 0 {
		return Reservation{}, &apperr.Conflict{Field: "status", Message: "seated by someone else just now"}
	}
	return s.reservation(ctx, storeID, id)
}

func cleanNote(v string) (string, error) {
	v = strings.TrimSpace(v)
	if utf8.RuneCountInString(v) > 300 {
		return "", apperr.Invalidf("note", "too long")
	}
	return v, nil
}
