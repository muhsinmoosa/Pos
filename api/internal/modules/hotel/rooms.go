package hotel

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
)

type RoomType struct {
	ID          string    `json:"id"`
	BusinessID  string    `json:"businessId"`
	Name        string    `json:"name"`
	Code        string    `json:"code"`
	BaseRate    int64     `json:"baseRate"`
	MaxAdults   int       `json:"maxAdults"`
	MaxChildren int       `json:"maxChildren"`
	TaxRateBps  int       `json:"taxRateBps"`
	Description string    `json:"description"`
	Active      bool      `json:"active"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

const roomTypeCols = `id, business_id, name, code, base_rate, max_adults, max_children, tax_rate_bps, description, active,
	created_at, updated_at`

func scanRoomType(row pgx.Row) (RoomType, error) {
	var t RoomType
	err := row.Scan(&t.ID, &t.BusinessID, &t.Name, &t.Code, &t.BaseRate, &t.MaxAdults, &t.MaxChildren, &t.TaxRateBps,
		&t.Description, &t.Active, &t.CreatedAt, &t.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return t, apperr.ErrNotFound
	}
	return t, err
}

type RoomTypeInput struct {
	Name        string `json:"name"`
	Code        string `json:"code"`
	BaseRate    int64  `json:"baseRate"`
	MaxAdults   int    `json:"maxAdults"`
	MaxChildren int    `json:"maxChildren"`
	TaxRateBps  int    `json:"taxRateBps"`
	Description string `json:"description"`
	Active      *bool  `json:"active"`
}

var codeRe = regexp.MustCompile(`^[A-Z0-9]{1,10}$`)

func (in *RoomTypeInput) clean() error {
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 80 {
		return apperr.Invalidf("name", "1–80 characters")
	}
	in.Code = strings.ToUpper(strings.TrimSpace(in.Code))
	if !codeRe.MatchString(in.Code) {
		return apperr.Invalidf("code", "1–10 letters or digits, e.g. DLXK")
	}
	if in.BaseRate < 0 {
		return apperr.Invalidf("baseRate", "0 or more")
	}
	if in.MaxAdults == 0 {
		in.MaxAdults = 2
	}
	if in.MaxAdults < 1 || in.MaxAdults > 20 {
		return apperr.Invalidf("maxAdults", "1–20")
	}
	if in.MaxChildren < 0 || in.MaxChildren > 20 {
		return apperr.Invalidf("maxChildren", "0–20")
	}
	if in.TaxRateBps < 0 || in.TaxRateBps > 10000 {
		return apperr.Invalidf("taxRateBps", "0–10000 basis points")
	}
	if utf8.RuneCountInString(in.Description) > 1000 {
		return apperr.Invalidf("description", "too long")
	}
	if in.Active == nil {
		t := true
		in.Active = &t
	}
	return nil
}

func codeConflict(err error, field, msg string) error {
	if _, ok := apperr.UniqueViolation(err); ok {
		return &apperr.Conflict{Field: field, Message: msg}
	}
	return err
}

// RoomTypes lists the business's room types to anyone who works there.
func (s *Service) RoomTypes(ctx context.Context, userID, businessID string) ([]RoomType, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+roomTypeCols+` FROM hotel_room_types WHERE business_id = $1 ORDER BY base_rate, name`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RoomType{}
	for rows.Next() {
		t, err := scanRoomType(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// SaveRoomType creates (id "") or updates a room type.
func (s *Service) SaveRoomType(ctx context.Context, userID, businessID, id string, in RoomTypeInput) (RoomType, error) {
	if err := s.biz.RequireBusiness(ctx, userID, CanManageHotel, businessID); err != nil {
		return RoomType{}, err
	}
	if err := in.clean(); err != nil {
		return RoomType{}, err
	}
	var t RoomType
	var err error
	if id == "" {
		t, err = scanRoomType(s.pool.QueryRow(ctx, `INSERT INTO hotel_room_types (business_id, name, code, base_rate, max_adults,
			max_children, tax_rate_bps, description, active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING `+roomTypeCols,
			businessID, in.Name, in.Code, in.BaseRate, in.MaxAdults, in.MaxChildren, in.TaxRateBps, in.Description, *in.Active))
	} else {
		if !apperr.IsUUID(id) {
			return RoomType{}, apperr.ErrNotFound
		}
		t, err = scanRoomType(s.pool.QueryRow(ctx, `UPDATE hotel_room_types SET name = $3, code = $4, base_rate = $5, max_adults = $6,
			max_children = $7, tax_rate_bps = $8, description = $9, active = $10, updated_at = now()
			WHERE id = $1 AND business_id = $2 RETURNING `+roomTypeCols,
			id, businessID, in.Name, in.Code, in.BaseRate, in.MaxAdults, in.MaxChildren, in.TaxRateBps, in.Description, *in.Active))
	}
	return t, codeConflict(err, "code", "another room type has this code")
}

type Room struct {
	ID           string    `json:"id"`
	StoreID      string    `json:"storeId"`
	RoomTypeID   string    `json:"roomTypeId"`
	RoomTypeName string    `json:"roomTypeName"`
	Number       string    `json:"number"`
	Floor        string    `json:"floor"`
	Housekeeping string    `json:"housekeeping"` // clean | dirty | inspected
	OutOfService bool      `json:"outOfService"`
	Notes        string    `json:"notes"`
	Active       bool      `json:"active"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

const roomSelect = `SELECT r.id, r.store_id, r.room_type_id, t.name, r.number, r.floor, r.housekeeping, r.out_of_service,
	r.notes, r.active, r.updated_at FROM hotel_rooms r JOIN hotel_room_types t ON t.id = r.room_type_id`

func scanRoom(row pgx.Row) (Room, error) {
	var r Room
	err := row.Scan(&r.ID, &r.StoreID, &r.RoomTypeID, &r.RoomTypeName, &r.Number, &r.Floor, &r.Housekeeping,
		&r.OutOfService, &r.Notes, &r.Active, &r.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, apperr.ErrNotFound
	}
	return r, err
}

// Rooms lists a property's rooms (removed ones only with all=true).
func (s *Service) Rooms(ctx context.Context, userID, storeID string, all bool) ([]Room, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return nil, err
	}
	q := roomSelect + ` WHERE r.store_id = $1`
	if !all {
		q += ` AND r.active`
	}
	rows, err := s.pool.Query(ctx, q+` ORDER BY r.floor, length(r.number), r.number`, storeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Room{}
	for rows.Next() {
		r, err := scanRoom(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

type RoomInput struct {
	RoomTypeID   string `json:"roomTypeId"`
	Number       string `json:"number"`
	Floor        string `json:"floor"`
	OutOfService bool   `json:"outOfService"`
	Notes        string `json:"notes"`
	Active       *bool  `json:"active"`
}

func (in *RoomInput) clean() error {
	if !apperr.IsUUID(in.RoomTypeID) {
		return apperr.Invalidf("roomTypeId", "choose a room type")
	}
	in.Number = strings.TrimSpace(in.Number)
	if in.Number == "" || utf8.RuneCountInString(in.Number) > 20 {
		return apperr.Invalidf("number", "1–20 characters")
	}
	in.Floor = strings.TrimSpace(in.Floor)
	if utf8.RuneCountInString(in.Floor) > 20 || utf8.RuneCountInString(in.Notes) > 500 {
		return apperr.Invalidf("notes", "too long")
	}
	if in.Active == nil {
		t := true
		in.Active = &t
	}
	return nil
}

func roomErr(err error) error {
	if _, ok := apperr.UniqueViolation(err); ok {
		return &apperr.Conflict{Field: "number", Message: "another room has this number"}
	}
	var fk interface{ SQLState() string }
	if errors.As(err, &fk) && fk.SQLState() == "23503" {
		return apperr.Invalidf("roomTypeId", "unknown room type")
	}
	return err
}

// countRooms counts active rooms of the business (the "hotel.rooms" limit).
func countRooms(ctx context.Context, tx pgx.Tx, businessID string) (n int, err error) {
	err = tx.QueryRow(ctx, `SELECT count(*) FROM hotel_rooms WHERE business_id = $1 AND active`, businessID).Scan(&n)
	return n, err
}

// SaveRoom creates (id "") or updates a room. Adding or re-activating a room counts against "hotel.rooms".
func (s *Service) SaveRoom(ctx context.Context, userID, storeID, id string, in RoomInput) (Room, error) {
	if err := s.biz.RequireStore(ctx, userID, CanManageRooms, storeID); err != nil {
		return Room{}, err
	}
	if err := in.clean(); err != nil {
		return Room{}, err
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Room{}, err
	}
	var rid string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		wasActive := false
		if id != "" {
			if !apperr.IsUUID(id) {
				return apperr.ErrNotFound
			}
			err := tx.QueryRow(ctx, `SELECT active FROM hotel_rooms WHERE id = $1 AND store_id = $2 FOR UPDATE`, id, storeID).Scan(&wasActive)
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.ErrNotFound
			}
			if err != nil {
				return err
			}
		}
		if *in.Active && !wasActive {
			if err := s.biz.CheckLimit(ctx, tx, businessID, LimitRooms, func() (int, error) { return countRooms(ctx, tx, businessID) }); err != nil {
				return err
			}
		}
		if id == "" {
			return tx.QueryRow(ctx, `INSERT INTO hotel_rooms (business_id, store_id, room_type_id, number, floor, out_of_service, notes, active)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
				businessID, storeID, in.RoomTypeID, in.Number, in.Floor, in.OutOfService, in.Notes, *in.Active).Scan(&rid)
		}
		rid = id
		_, err := tx.Exec(ctx, `UPDATE hotel_rooms SET room_type_id = $3, number = $4, floor = $5, out_of_service = $6, notes = $7,
			active = $8, updated_at = now() WHERE id = $1 AND store_id = $2`,
			id, storeID, in.RoomTypeID, in.Number, in.Floor, in.OutOfService, in.Notes, *in.Active)
		return err
	})
	if err != nil {
		return Room{}, roomErr(err)
	}
	return scanRoom(s.pool.QueryRow(ctx, roomSelect+` WHERE r.id = $1`, rid))
}

var housekeepingStates = map[string]bool{"clean": true, "dirty": true, "inspected": true}

// SetHousekeeping records a room's cleaning status (housekeepers and the front desk).
func (s *Service) SetHousekeeping(ctx context.Context, userID, storeID, roomID, status string) (Room, error) {
	if err := s.biz.RequireStore(ctx, userID, CanHousekeep, storeID); err != nil {
		return Room{}, err
	}
	if !apperr.IsUUID(roomID) {
		return Room{}, apperr.ErrNotFound
	}
	if !housekeepingStates[status] {
		return Room{}, apperr.Invalidf("status", "clean, dirty or inspected")
	}
	tag, err := s.pool.Exec(ctx, `UPDATE hotel_rooms SET housekeeping = $3, updated_at = now() WHERE id = $1 AND store_id = $2 AND active`,
		roomID, storeID, status)
	if err != nil {
		return Room{}, err
	}
	if tag.RowsAffected() == 0 {
		return Room{}, apperr.ErrNotFound
	}
	return scanRoom(s.pool.QueryRow(ctx, roomSelect+` WHERE r.id = $1`, roomID))
}
