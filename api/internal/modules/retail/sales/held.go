package sales

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
)

// Held bills: a till parks a cart (the customer went to fetch something) and any till of the store recalls it.
// The cart is the sale input the till will send, kept as the till wrote it.

type HeldBill struct {
	ID         string          `json:"id"`
	StoreID    string          `json:"storeId"`
	Label      string          `json:"label"`
	Cart       json.RawMessage `json:"cart"`
	Total      int64           `json:"total"`
	HeldBy     string          `json:"heldBy"`
	HeldByName string          `json:"heldByName"`
	CreatedAt  time.Time       `json:"createdAt"`
}

type HoldInput struct {
	Label string          `json:"label"`
	Cart  json.RawMessage `json:"cart"`
	Total int64           `json:"total"`
}

const heldSelect = `SELECT h.id, h.store_id, h.label, h.cart, h.total, h.held_by, COALESCE(NULLIF(u.name, ''), u.email), h.created_at
	FROM retail_held_bills h JOIN users u ON u.id = h.held_by`

func scanHeld(row pgx.Row) (HeldBill, error) {
	var h HeldBill
	err := row.Scan(&h.ID, &h.StoreID, &h.Label, &h.Cart, &h.Total, &h.HeldBy, &h.HeldByName, &h.CreatedAt)
	return h, err
}

func (s *Service) HeldBills(ctx context.Context, userID, storeID string) ([]HeldBill, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, heldSelect+` WHERE h.store_id = $1 ORDER BY h.created_at`, storeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []HeldBill{}
	for rows.Next() {
		h, err := scanHeld(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

func (s *Service) Hold(ctx context.Context, userID, storeID string, in HoldInput) (HeldBill, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return HeldBill{}, err
	}
	in.Label = strings.TrimSpace(in.Label)
	if utf8.RuneCountInString(in.Label) > 60 {
		return HeldBill{}, apperr.Invalidf("label", "up to 60 characters")
	}
	var probe struct {
		Lines []json.RawMessage `json:"lines"`
	}
	if len(in.Cart) == 0 || len(in.Cart) > 256*1024 || json.Unmarshal(in.Cart, &probe) != nil || len(probe.Lines) == 0 {
		return HeldBill{}, apperr.Invalidf("cart", "a cart with lines")
	}
	var count int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM retail_held_bills WHERE store_id = $1`, storeID).Scan(&count); err != nil {
		return HeldBill{}, err
	}
	if count >= 50 {
		return HeldBill{}, &apperr.Conflict{Field: "cart", Message: "50 bills are on hold already: recall or drop some"}
	}
	var id string
	if err := s.pool.QueryRow(ctx, `INSERT INTO retail_held_bills (store_id, label, cart, total, held_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
		storeID, in.Label, in.Cart, in.Total, userID).Scan(&id); err != nil {
		return HeldBill{}, err
	}
	return scanHeld(s.pool.QueryRow(ctx, heldSelect+` WHERE h.id = $1`, id))
}

// Recall takes a held bill off hold and returns it; two tills recalling at once can't both get it.
func (s *Service) Recall(ctx context.Context, userID, storeID, id string) (HeldBill, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return HeldBill{}, err
	}
	if !apperr.IsUUID(id) {
		return HeldBill{}, apperr.ErrNotFound
	}
	var h HeldBill
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		h, err = scanHeld(tx.QueryRow(ctx, heldSelect+` WHERE h.id = $1 AND h.store_id = $2 FOR UPDATE OF h`, id, storeID))
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `DELETE FROM retail_held_bills WHERE id = $1`, id)
		return err
	})
	return h, err
}
