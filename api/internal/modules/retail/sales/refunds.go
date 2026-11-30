package sales

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

type RefundInput struct {
	ID    string `json:"id"`
	Lines []struct {
		LineID   string  `json:"lineId"`
		Quantity float64 `json:"quantity"`
	} `json:"lines"`
	Method  string `json:"method"`
	Reason  string `json:"reason"`
	Restock *bool  `json:"restock"`
}

// share is the part of amount for refunding `part` of `whole` after `done` was already refunded. Working from
// cumulative shares means the last refund of a line returns exactly what is left (no rounding drift).
func share(amount, whole, done, part int64) int64 {
	return money.DivRound(amount*(done+part), whole) - money.DivRound(amount*done, whole)
}

// Refund returns some or all of a sale's items. Managers and business owners/admins only.
func (s *Service) Refund(ctx context.Context, userID, storeID, saleID string, in RefundInput) (Refund, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanRefund, storeID); err != nil {
		return Refund{}, err
	}
	if !apperr.IsUUID(saleID) {
		return Refund{}, apperr.ErrNotFound
	}
	saleID = strings.ToLower(saleID)
	if !apperr.IsUUID(in.ID) {
		return Refund{}, apperr.Invalidf("id", "a UUID made by the client")
	}
	in.ID = strings.ToLower(in.ID)
	if !methods[in.Method] {
		return Refund{}, apperr.Invalidf("method", "cash, card, upi or other")
	}
	if len(in.Lines) == 0 || len(in.Lines) > maxLines {
		return Refund{}, apperr.Invalidf("lines", "choose what to refund")
	}
	in.Reason = strings.TrimSpace(in.Reason)
	if utf8.RuneCountInString(in.Reason) > 300 {
		return Refund{}, apperr.Invalidf("reason", "too long")
	}
	restock := in.Restock == nil || *in.Restock

	if r, err := s.refund(ctx, in.ID); err == nil {
		if r.SaleID != saleID {
			return Refund{}, &apperr.Conflict{Field: "id", Message: "this refund ID is already used"}
		}
		return r, nil // resent
	} else if !errors.Is(err, apperr.ErrNotFound) {
		return Refund{}, err
	}

	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var businessID string
		err := tx.QueryRow(ctx, `SELECT st.business_id FROM retail_sales s JOIN stores st ON st.id = s.store_id
			WHERE s.id = $1 AND s.store_id = $2 FOR UPDATE OF s`, saleID, storeID).Scan(&businessID)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		type lineRow struct {
			productID                 string
			qty, refunded, total, tax int64
		}
		lines := map[string]lineRow{}
		rows, err := tx.Query(ctx, `SELECT id, product_id, quantity_milli, refunded_quantity_milli, total, tax FROM retail_sale_lines WHERE sale_id = $1`, saleID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var l lineRow
			if err := rows.Scan(&id, &l.productID, &l.qty, &l.refunded, &l.total, &l.tax); err != nil {
				rows.Close()
				return err
			}
			lines[id] = l
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}

		if _, err := tx.Exec(ctx, `INSERT INTO retail_refunds (id, sale_id, amount, tax, method, reason, restock, user_id)
			VALUES ($1, $2, 0, 0, $3, $4, $5, $6)`, in.ID, saleID, in.Method, in.Reason, restock, userID); err != nil {
			return err
		}
		var amount, tax int64
		seen := map[string]bool{}
		for i, rl := range in.Lines {
			f := fmt.Sprintf("lines[%d]", i)
			id := strings.ToLower(rl.LineID)
			l, ok := lines[id]
			if !ok || seen[id] {
				return apperr.Invalidf(f+".lineId", "not a line of this sale (or listed twice)")
			}
			seen[id] = true
			m, ok := qty.ToMilli(rl.Quantity)
			if !ok || m <= 0 {
				return apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
			}
			if l.refunded+m > l.qty {
				return apperr.Invalidf(f+".quantity", fmt.Sprintf("only %v left to refund", qty.FromMilli(l.qty-l.refunded)))
			}
			a := share(l.total, l.qty, l.refunded, m)
			t := share(l.tax, l.qty, l.refunded, m)
			amount += a
			tax += t
			if _, err := tx.Exec(ctx, `INSERT INTO retail_refund_lines (refund_id, line_id, quantity_milli, amount, tax) VALUES ($1, $2, $3, $4, $5)`,
				in.ID, id, m, a, t); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE retail_sale_lines SET refunded_quantity_milli = refunded_quantity_milli + $2 WHERE id = $1`, id, m); err != nil {
				return err
			}
			if restock {
				if err := moveStock(ctx, tx, storeID, businessID, l.productID, m, "refund", saleID, userID); err != nil {
					return err
				}
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE retail_refunds SET amount = $2, tax = $3 WHERE id = $1`, in.ID, amount, tax); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE retail_sales SET refunded = refunded + $2 WHERE id = $1`, saleID, amount)
		return err
	})
	if pk, ok := apperr.UniqueViolation(err); ok && pk == "retail_refunds_pkey" {
		if r, gerr := s.refund(ctx, in.ID); gerr == nil && r.SaleID == saleID {
			return r, nil
		}
		return Refund{}, &apperr.Conflict{Field: "id", Message: "this refund ID is already used"}
	}
	if err != nil {
		return Refund{}, err
	}
	return s.refund(ctx, in.ID)
}

func (s *Service) refund(ctx context.Context, id string) (Refund, error) {
	var r Refund
	err := s.pool.QueryRow(ctx, `SELECT r.id, r.sale_id, r.amount, r.tax, r.method, r.reason, r.user_id, r.created_at,
		COALESCE(json_agg(json_build_object('lineId', rl.line_id, 'quantity', rl.quantity_milli / 1000.0, 'amount', rl.amount)
			ORDER BY rl.line_id) FILTER (WHERE rl.line_id IS NOT NULL), '[]')
		FROM retail_refunds r LEFT JOIN retail_refund_lines rl ON rl.refund_id = r.id WHERE r.id = $1 GROUP BY r.id`, id).
		Scan(&r.ID, &r.SaleID, &r.Amount, &r.Tax, &r.Method, &r.Reason, &r.UserID, &r.CreatedAt, &r.Lines)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, apperr.ErrNotFound
	}
	return r, err
}
