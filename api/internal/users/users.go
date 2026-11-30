// Package users keeps a local copy of Kratos identities (for staff lists, receipts and joins).
package users

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/auth"
)

type Store struct{ pool *pgxpool.Pool }

func NewStore(pool *pgxpool.Pool) *Store { return &Store{pool: pool} }

// Upsert creates or refreshes the user row (Kratos is the source of truth). Writes only when something changed.
// The email is stored only once verified: staff are added by email, and an unverified address proves nothing.
func (s *Store) Upsert(ctx context.Context, u auth.User) error {
	email := ""
	if u.EmailVerified {
		email = strings.ToLower(u.Email)
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO users (id, email, name) VALUES ($1, $2, $3)
		ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name, updated_at = now()
		WHERE (users.email, users.name) IS DISTINCT FROM (EXCLUDED.email, EXCLUDED.name)`,
		u.ID, email, u.Name)
	return err
}
