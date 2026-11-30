package business

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
)

type Member struct {
	UserID string `json:"userId"`
	Email  string `json:"email"`
	Name   string `json:"name"`
	// Role is the main role (business: owner/admin; store: manager first, else the first store role).
	Role      string    `json:"role"`
	Roles     []string  `json:"roles"`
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
		m.Roles = []string{m.Role}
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
	m.Roles = []string{m.Role}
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
	return s.storeMembers(ctx, s.pool, storeID, "")
}

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// storeMembers lists people with roles in a store (one entry per person, all their roles), or one person.
func (s *Service) storeMembers(ctx context.Context, q querier, storeID, onlyUser string) ([]Member, error) {
	rows, err := q.Query(ctx, `SELECT u.id, u.email, u.name, min(m.created_at),
		array_agg(m.role ORDER BY m.role = 'manager' DESC, m.role)
		FROM store_members m JOIN users u ON u.id = m.user_id
		WHERE m.store_id = $1 AND ($2 = '' OR m.user_id::text = $2)
		GROUP BY u.id ORDER BY min(m.created_at)`, storeID, onlyUser)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Member{}
	for rows.Next() {
		var m Member
		if err := rows.Scan(&m.UserID, &m.Email, &m.Name, &m.CreatedAt, &m.Roles); err != nil {
			return nil, err
		}
		m.Role = m.Roles[0]
		out = append(out, m)
	}
	return out, rows.Err()
}

// checkGrant: the role exists, its module is on for the store's business, and elevated roles (manager) are given
// or taken only by business owners/admins.
func (s *Service) checkGrant(ctx context.Context, userID, storeID, role string) error {
	r, ok := s.reg.Role(role)
	if !ok {
		return apperr.Invalidf("role", "unknown role")
	}
	if mod, _ := s.reg.RoleModule(role); mod != "" {
		var on bool
		if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM stores st JOIN business_modules bm ON bm.business_id = st.business_id
			WHERE st.id = $1 AND bm.module = $2)`, storeID, mod).Scan(&on); err != nil {
			return err
		}
		if !on {
			return apperr.Invalidf("role", "turn on the "+mod+" module first")
		}
	}
	if r.Elevated {
		return s.RequireStore(ctx, userID, authz.CanManageStore, storeID)
	}
	return nil
}

// AddStoreMember gives someone a role in a store (they keep any other roles there). Store managers may give
// non-elevated roles (cashier, receptionist…); only business owners/admins give manager.
func (s *Service) AddStoreMember(ctx context.Context, userID, storeID, email, role string) (Member, error) {
	if err := s.RequireStore(ctx, userID, authz.CanManageStaff, storeID); err != nil {
		return Member{}, err
	}
	if err := s.checkGrant(ctx, userID, storeID, role); err != nil {
		return Member{}, err
	}
	var m Member
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		uid, err := s.userByEmail(ctx, tx, email)
		if err != nil {
			return err
		}
		var already int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM store_members WHERE store_id = $1 AND user_id = $2`, storeID, uid).Scan(&already); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO store_members (store_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, storeID, uid, role)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return &apperr.Conflict{Field: "role", Message: "already has this role here"}
		}
		writes := []authz.Tuple{{User: authz.User(uid), Relation: role, Object: authz.Store(storeID)}}
		if already == 0 {
			writes = append(writes, authz.Tuple{User: authz.User(uid), Relation: "member", Object: authz.Store(storeID)})
		}
		if err := authz.Enqueue(ctx, tx, writes, nil); err != nil {
			return err
		}
		list, err := s.storeMembers(ctx, tx, storeID, uid)
		if err == nil && len(list) == 1 {
			m = list[0]
		}
		return err
	})
	if err != nil {
		return Member{}, err
	}
	s.fga.Flush(ctx)
	return m, nil
}

// RemoveStoreMember takes one role away, or every role when role is "" (they leave the store).
func (s *Service) RemoveStoreMember(ctx context.Context, userID, storeID, memberID, role string) error {
	if err := s.RequireStore(ctx, userID, authz.CanManageStaff, storeID); err != nil {
		return err
	}
	if !apperr.IsUUID(memberID) {
		return apperr.ErrNotFound
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT role FROM store_members WHERE store_id = $1 AND user_id = $2 FOR UPDATE`, storeID, memberID)
		if err != nil {
			return err
		}
		var have []string
		for rows.Next() {
			var r string
			if err := rows.Scan(&r); err != nil {
				rows.Close()
				return err
			}
			have = append(have, r)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		remove := have
		if role != "" {
			if !slices.Contains(have, role) {
				return apperr.ErrNotFound
			}
			remove = []string{role}
		}
		if len(remove) == 0 {
			return apperr.ErrNotFound
		}
		var deletes []authz.Tuple
		for _, r := range remove {
			if def, ok := s.reg.Role(r); ok && def.Elevated {
				if err := s.RequireStore(ctx, userID, authz.CanManageStore, storeID); err != nil {
					return err // a manager can't remove another manager
				}
			}
			deletes = append(deletes, authz.Tuple{User: authz.User(memberID), Relation: r, Object: authz.Store(storeID)})
		}
		if _, err := tx.Exec(ctx, `DELETE FROM store_members WHERE store_id = $1 AND user_id = $2 AND role = ANY($3)`,
			storeID, memberID, remove); err != nil {
			return err
		}
		if len(remove) == len(have) {
			deletes = append(deletes, authz.Tuple{User: authz.User(memberID), Relation: "member", Object: authz.Store(storeID)})
		}
		return authz.Enqueue(ctx, tx, nil, deletes)
	})
	if err != nil {
		return err
	}
	s.fga.Flush(ctx)
	return nil
}
