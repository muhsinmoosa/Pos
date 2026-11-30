package hotel

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
)

type Guest struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Phone     string    `json:"phone"`
	Email     string    `json:"email"`
	IDType    string    `json:"idType"`
	IDNumber  string    `json:"idNumber"`
	Address   string    `json:"address"`
	Notes     string    `json:"notes"`
	CreatedAt time.Time `json:"createdAt"`
}

const guestCols = `g.id, g.name, g.phone, g.email, g.id_type, g.id_number, g.address, g.notes, g.created_at`

func scanGuest(row pgx.Row) (Guest, error) {
	var g Guest
	err := row.Scan(&g.ID, &g.Name, &g.Phone, &g.Email, &g.IDType, &g.IDNumber, &g.Address, &g.Notes, &g.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return g, apperr.ErrNotFound
	}
	return g, err
}

type GuestInput struct {
	Name     string `json:"name"`
	Phone    string `json:"phone"`
	Email    string `json:"email"`
	IDType   string `json:"idType"`
	IDNumber string `json:"idNumber"`
	Address  string `json:"address"`
	Notes    string `json:"notes"`
}

func (in *GuestInput) clean(prefix string) error {
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 120 {
		return apperr.Invalidf(prefix+"name", "1–120 characters")
	}
	in.Phone, in.Email = strings.TrimSpace(in.Phone), strings.ToLower(strings.TrimSpace(in.Email))
	in.IDType, in.IDNumber = strings.TrimSpace(in.IDType), strings.TrimSpace(in.IDNumber)
	for _, f := range []struct {
		name, v string
		max     int
	}{{"phone", in.Phone, 40}, {"email", in.Email, 320}, {"idType", in.IDType, 40}, {"idNumber", in.IDNumber, 60},
		{"address", in.Address, 500}, {"notes", in.Notes, 1000}} {
		if utf8.RuneCountInString(f.v) > f.max {
			return apperr.Invalidf(prefix+f.name, "too long")
		}
	}
	if in.Email != "" && !strings.Contains(in.Email, "@") {
		return apperr.Invalidf(prefix+"email", "an email address")
	}
	return nil
}

// Guests searches the business's guests by name, phone or email (front desk of any of its properties).
func (s *Service) Guests(ctx context.Context, userID, storeID, q string, limit int) ([]Guest, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return nil, err
	}
	pattern := "%" + strings.ToLower(strings.TrimSpace(q)) + "%"
	rows, err := s.pool.Query(ctx, `SELECT `+guestCols+` FROM hotel_guests g JOIN stores st ON st.business_id = g.business_id
		WHERE st.id = $1 AND (lower(g.name) LIKE $2 OR g.phone LIKE $2 OR g.email LIKE $2)
		ORDER BY g.updated_at DESC LIMIT $3`, storeID, pattern, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Guest{}
	for rows.Next() {
		g, err := scanGuest(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func createGuest(ctx context.Context, tx pgx.Tx, businessID string, in GuestInput) (string, error) {
	var id string
	err := tx.QueryRow(ctx, `INSERT INTO hotel_guests (business_id, name, phone, email, id_type, id_number, address, notes)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
		businessID, in.Name, in.Phone, in.Email, in.IDType, in.IDNumber, in.Address, in.Notes).Scan(&id)
	return id, err
}

// SaveGuest creates (id "") or updates a guest of the property's business.
func (s *Service) SaveGuest(ctx context.Context, userID, storeID, id string, in GuestInput) (Guest, error) {
	if err := s.biz.RequireStore(ctx, userID, CanFrontDesk, storeID); err != nil {
		return Guest{}, err
	}
	if err := in.clean(""); err != nil {
		return Guest{}, err
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Guest{}, err
	}
	if id == "" {
		err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			id, err = createGuest(ctx, tx, businessID, in)
			return err
		})
	} else {
		if !apperr.IsUUID(id) {
			return Guest{}, apperr.ErrNotFound
		}
		var tag interface{ RowsAffected() int64 }
		tag, err = s.pool.Exec(ctx, `UPDATE hotel_guests SET name = $3, phone = $4, email = $5, id_type = $6, id_number = $7,
			address = $8, notes = $9, updated_at = now() WHERE id = $1 AND business_id = $2`,
			id, businessID, in.Name, in.Phone, in.Email, in.IDType, in.IDNumber, in.Address, in.Notes)
		if err == nil && tag.RowsAffected() == 0 {
			return Guest{}, apperr.ErrNotFound
		}
	}
	if err != nil {
		return Guest{}, err
	}
	return scanGuest(s.pool.QueryRow(ctx, `SELECT `+guestCols+` FROM hotel_guests g WHERE g.id = $1`, id))
}
