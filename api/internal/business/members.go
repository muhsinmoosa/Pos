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

type Member struct {
	UserID    string    `json:"userId"`
	Email     string    `json:"email"`
	Name      string    `json:"name"`
	Role      string    `json:"role"`
	CreatedAt time.Time `json:"createdAt"`
}

func scanMembers(rows pgx.Rows) ([]Member, error) {
	defer rows.Close()
	out := []Member{}
	for rows.Next() {
		var m Member
		if err := rows.Scan(&m.UserID, &m.Email, &m.Name, &m.Role, &m.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// userByEmail finds someone who has signed in at least once (users are copied from Kratos on first request).
func (s *Service) userByEmail(ctx context.Context, tx pgx.Tx, email string) (string, error) {
	email = strings.ToLower(strings.TrimSpace(email))
	if !strings.Contains(email, "@") {
		return "", apperr.Invalidf("email", "enter an email address")
	}
	var id string
	err := tx.QueryRow(ctx, `SELECT id FROM users WHERE lower(email) = $1 ORDER BY created_at LIMIT 1`, email).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", apperr.Invalidf("email", "no account with this verified email yet: ask them to sign up in the app first")
	}
	return id, err
}

func (s *Service) BusinessMembers(ctx context.Context, userID, businessID string) ([]Member, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageStaff, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT u.id, u.email, u.name, m.role, m.created_at FROM business_members m
		JOIN users u ON u.id = m.user_id WHERE m.business_id = $1 ORDER BY m.created_at`, businessID)
	if err != nil {
		return nil, err
	}
	return scanMembers(rows)
}

// AddBusinessMember makes someone a business admin (ownership is never granted here).
func (s *Service) AddBusinessMember(ctx context.Context, userID, businessID, email, role string) (Member, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageStaff, businessID); err != nil {
		return Member{}, err
	}
	if role != "admin" {
		return Member{}, apperr.Invalidf("role", "admin")
	}
	var m Member
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		uid, err := s.userByEmail(ctx, tx, email)
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, $3)
			ON CONFLICT DO NOTHING`, businessID, uid, role)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return &apperr.Conflict{Field: "email", Message: "already on the team"}
		}
		if err := authz.Enqueue(ctx, tx, []authz.Tuple{{User: authz.User(uid), Relation: role, Object: authz.Business(businessID)}}, nil); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `SELECT u.id, u.email, u.name, m.role, m.created_at FROM business_members m
			JOIN users u ON u.id = m.user_id WHERE m.business_id = $1 AND m.user_id = $2`, businessID, uid).
			Scan(&m.UserID, &m.Email, &m.Name, &m.Role, &m.CreatedAt)
	})
	if err != nil {
		return Member{}, err
	}
	s.fga.Flush(ctx)
	return m, nil
}

func (s *Service) RemoveBusinessMember(ctx context.Context, userID, businessID, memberID string) error {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageStaff, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(memberID) {
		return apperr.ErrNotFound
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var role string
		err := tx.QueryRow(ctx, `DELETE FROM business_members WHERE business_id = $1 AND user_id = $2 AND role <> 'owner'
			RETURNING role`, businessID, memberID).Scan(&role)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound // not a member, or the owner (can't be removed)
		}
		if err != nil {
			return err
		}
		return authz.Enqueue(ctx, tx, nil, []authz.Tuple{{User: authz.User(memberID), Relation: role, Object: authz.Business(businessID)}})
	})
	if err != nil {
		return err
	}
	s.fga.Flush(ctx)
	return nil
}

func (s *Service) StoreMembers(ctx context.Context, userID, storeID string) ([]Member, error) {
	if err := s.RequireStore(ctx, userID, authz.CanManageStaff, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT u.id, u.email, u.name, m.role, m.created_at FROM store_members m
		JOIN users u ON u.id = m.user_id WHERE m.store_id = $1 ORDER BY m.role, m.created_at`, storeID)
	if err != nil {
		return nil, err
	}
	return scanMembers(rows)
}

// AddStoreMember adds a manager or cashier. Store managers may add cashiers; only business owners/admins add
// managers.
func (s *Service) AddStoreMember(ctx context.Context, userID, storeID, email, role string) (Member, error) {
	if err := s.RequireStore(ctx, userID, authz.CanManageStaff, storeID); err != nil {
		return Member{}, err
	}
	if role != "manager" && role != "cashier" {
		return Member{}, apperr.Invalidf("role", "manager or cashier")
	}
	if role == "manager" {
		if err := s.RequireStore(ctx, userID, authz.CanManageStore, storeID); err != nil {
			return Member{}, err
		}
	}
	var m Member
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		uid, err := s.userByEmail(ctx, tx, email)
		if err != nil {
			return err
		}
		var old string
		err = tx.QueryRow(ctx, `SELECT role FROM store_members WHERE store_id = $1 AND user_id = $2 FOR UPDATE`, storeID, uid).Scan(&old)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if old == role {
			return &apperr.Conflict{Field: "email", Message: "already a " + role + " here"}
		}
		if old == "manager" {
			if err := s.RequireStore(ctx, userID, authz.CanManageStore, storeID); err != nil {
				return err // a manager can't demote another manager
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO store_members (store_id, user_id, role) VALUES ($1, $2, $3)
			ON CONFLICT (store_id, user_id) DO UPDATE SET role = EXCLUDED.role`, storeID, uid, role); err != nil {
			return err
		}
		var deletes []authz.Tuple
		if old != "" {
			deletes = append(deletes, authz.Tuple{User: authz.User(uid), Relation: old, Object: authz.Store(storeID)})
		}
		if err := authz.Enqueue(ctx, tx, nil, deletes); err != nil {
			return err
		}
		if err := authz.Enqueue(ctx, tx, []authz.Tuple{{User: authz.User(uid), Relation: role, Object: authz.Store(storeID)}}, nil); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `SELECT u.id, u.email, u.name, m.role, m.created_at FROM store_members m
			JOIN users u ON u.id = m.user_id WHERE m.store_id = $1 AND m.user_id = $2`, storeID, uid).
			Scan(&m.UserID, &m.Email, &m.Name, &m.Role, &m.CreatedAt)
	})
	if err != nil {
		return Member{}, err
	}
	s.fga.Flush(ctx)
	return m, nil
}

func (s *Service) RemoveStoreMember(ctx context.Context, userID, storeID, memberID string) error {
	if err := s.RequireStore(ctx, userID, authz.CanManageStaff, storeID); err != nil {
		return err
	}
	if !apperr.IsUUID(memberID) {
		return apperr.ErrNotFound
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var role string
		err := tx.QueryRow(ctx, `SELECT role FROM store_members WHERE store_id = $1 AND user_id = $2 FOR UPDATE`, storeID, memberID).Scan(&role)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		if role == "manager" {
			if err := s.RequireStore(ctx, userID, authz.CanManageStore, storeID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM store_members WHERE store_id = $1 AND user_id = $2`, storeID, memberID); err != nil {
			return err
		}
		return authz.Enqueue(ctx, tx, nil, []authz.Tuple{{User: authz.User(memberID), Relation: role, Object: authz.Store(storeID)}})
	})
	if err != nil {
		return err
	}
	s.fga.Flush(ctx)
	return nil
}
