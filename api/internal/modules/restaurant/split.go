package restaurant

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
)

// Splitting a bill into checks, and merging orders (tables). A check is an order of its own (parent_id = the order
// it came from) with its own number, invoice number and payments; lines keep their KOTs.

type SplitInput struct {
	Mode   string     `json:"mode"`   // items | equal | seat
	Parts  int        `json:"parts"`  // equal: into how many checks (2–20)
	Checks [][]string `json:"checks"` // items: the line IDs of each new check (the rest stays on this order)
}

type splitMove struct {
	lineID string
	milli  int64 // 0 = the whole line moves
}

// Split splits a running, unpaid order into checks: by items (lines chosen per check), equally (every line's
// quantity shared out), or by seat (each seat's lines; shared lines stay). Returns this order and the new checks.
func (s *Service) Split(ctx context.Context, userID, storeID, orderID string, in SplitInput) ([]Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return nil, err
	}
	if !apperr.IsUUID(orderID) {
		return nil, apperr.ErrNotFound
	}
	orderID = strings.ToLower(orderID)
	ids := []string{orderID}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		status, typ, err := lockOrder(ctx, tx, storeID, orderID)
		if err != nil {
			return err
		}
		if typ == "online" || (status != "open" && status != "billed") {
			return apperr.Invalidf("status", "only running orders split")
		}
		var paid int64
		if err := tx.QueryRow(ctx, `SELECT paid FROM restaurant_orders WHERE id = $1`, orderID).Scan(&paid); err != nil {
			return err
		}
		if paid > 0 {
			return apperr.Invalidf("status", "payments were taken on this bill")
		}
		type live struct {
			id    string
			milli int64
			seat  int
		}
		rows, err := tx.Query(ctx, `SELECT id, quantity_milli, seat FROM restaurant_order_lines WHERE order_id = $1 AND NOT voided
			ORDER BY position`, orderID)
		if err != nil {
			return err
		}
		lines, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (live, error) {
			var l live
			return l, r.Scan(&l.id, &l.milli, &l.seat)
		})
		if err != nil {
			return err
		}
		var groups [][]splitMove
		switch in.Mode {
		case "items":
			if len(in.Checks) == 0 || len(in.Checks) > 20 {
				return apperr.Invalidf("checks", "1–20 new checks")
			}
			used := map[string]bool{}
			for i, c := range in.Checks {
				if len(c) == 0 {
					return apperr.Invalidf(fmt.Sprintf("checks[%d]", i), "choose at least one item")
				}
				var g []splitMove
				for _, id := range c {
					id = strings.ToLower(id)
					if used[id] || !slices.ContainsFunc(lines, func(l live) bool { return l.id == id }) {
						return apperr.Invalidf(fmt.Sprintf("checks[%d]", i), "unknown item, voided, or in two checks")
					}
					used[id] = true
					g = append(g, splitMove{lineID: id})
				}
				groups = append(groups, g)
			}
			if len(used) == len(lines) {
				return apperr.Invalidf("checks", "leave at least one item on this check")
			}
		case "seat":
			bySeat := map[int][]splitMove{}
			var seats []int
			shared := false
			for _, l := range lines {
				if l.seat == 0 {
					shared = true
					continue
				}
				if _, ok := bySeat[l.seat]; !ok {
					seats = append(seats, l.seat)
				}
				bySeat[l.seat] = append(bySeat[l.seat], splitMove{lineID: l.id})
			}
			slices.Sort(seats)
			if !shared && len(seats) > 0 {
				seats = seats[1:] // the first seat keeps this check
			}
			if len(seats) == 0 {
				return apperr.Invalidf("mode", "give items seat numbers to split by seat")
			}
			for _, seat := range seats {
				groups = append(groups, bySeat[seat])
			}
		case "equal":
			if in.Parts < 2 || in.Parts > 20 {
				return apperr.Invalidf("parts", "2–20")
			}
			groups = make([][]splitMove, in.Parts-1)
			for _, l := range lines {
				share := l.milli / int64(in.Parts)
				if share == 0 {
					return apperr.Invalidf("parts", "too few items to share that many ways")
				}
				for i := range groups {
					groups[i] = append(groups[i], splitMove{lineID: l.id, milli: share})
				}
			}
		default:
			return apperr.Invalidf("mode", "items, equal or seat")
		}
		if len(lines) == 0 {
			return apperr.Invalidf("lines", "nothing to split")
		}
		parent := orderID
		var grand *string
		if err := tx.QueryRow(ctx, `SELECT parent_id FROM restaurant_orders WHERE id = $1`, orderID).Scan(&grand); err != nil {
			return err
		}
		if grand != nil {
			parent = *grand // checks of checks hang off the first order
		}
		for _, g := range groups {
			number, err := nextNumber(ctx, tx, storeID, "next_order_no")
			if err != nil {
				return err
			}
			var id string
			if err := tx.QueryRow(ctx, `INSERT INTO restaurant_orders (store_id, business_id, number, type, channel, covers, status,
				customer_name, customer_phone, customer_address, note, discount_bps, created_by, billed_at, customer_id,
				service_charge_bps, service_charge_rate, parent_id)
				SELECT store_id, business_id, $2, type, channel, 0, status, customer_name, customer_phone, customer_address, note,
				discount_bps, created_by, billed_at, customer_id, service_charge_bps, service_charge_rate, $3
				FROM restaurant_orders WHERE id = $1 RETURNING id`, orderID, number, parent).Scan(&id); err != nil {
				return err
			}
			for pos, m := range g {
				if m.milli == 0 {
					_, err = tx.Exec(ctx, `UPDATE restaurant_order_lines SET order_id = $2, position = $3 WHERE id = $1`, m.lineID, id, pos)
				} else {
					_, err = tx.Exec(ctx, `WITH src AS (UPDATE restaurant_order_lines SET quantity_milli = quantity_milli - $4
						WHERE id = $1 RETURNING *)
						INSERT INTO restaurant_order_lines (order_id, position, item_id, external_item_id, name, station, quantity_milli,
						unit_price, tax_rate_bps, note, kot_id, voided, void_reason, created_by, created_at, tax_rate, tax_code,
						packaging, variant_id, modifiers, parts, recipe_scale_milli, course, seat, guest, accepted)
						SELECT $2, $3, item_id, external_item_id, name, station, $4, unit_price, tax_rate_bps, note, kot_id, voided,
						void_reason, created_by, created_at, tax_rate, tax_code, packaging, variant_id, modifiers, parts,
						recipe_scale_milli, course, seat, guest, accepted FROM src`, m.lineID, id, pos, m.milli)
				}
				if err != nil {
					return err
				}
			}
			if err := s.recalc(ctx, tx, id); err != nil {
				return err
			}
			if status == "billed" {
				if err := assignInvoice(ctx, tx, storeID, id); err != nil {
					return err
				}
			}
			ids = append(ids, id)
		}
		return s.recalc(ctx, tx, orderID)
	})
	if err != nil {
		return nil, err
	}
	out := make([]Order, 0, len(ids))
	for _, id := range ids {
		o, err := s.order(ctx, s.pool, storeID, id)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, nil
}

// Merge moves every line and ticket of another open order (another table, say) into this one; the other order
// closes as merged and its table is free.
func (s *Service) Merge(ctx context.Context, userID, storeID, orderID, otherID string) (Order, error) {
	if err := s.biz.RequireStore(ctx, userID, CanTakeOrders, storeID); err != nil {
		return Order{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Order{}, apperr.ErrNotFound
	}
	if !apperr.IsUUID(otherID) {
		return Order{}, apperr.Invalidf("orderId", "choose the order to merge in")
	}
	orderID, otherID = strings.ToLower(orderID), strings.ToLower(otherID)
	if orderID == otherID {
		return Order{}, apperr.Invalidf("orderId", "that is this order")
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		first, second := orderID, otherID
		if second < first {
			first, second = second, first // lock in a fixed order
		}
		for _, id := range []string{first, second} {
			status, typ, err := lockOrder(ctx, tx, storeID, id)
			if errors.Is(err, apperr.ErrNotFound) && id == otherID {
				return apperr.Invalidf("orderId", "unknown order")
			}
			if err != nil {
				return err
			}
			if typ == "online" || status != "open" {
				return apperr.Invalidf("status", "only open orders merge (reopen billed ones first)")
			}
		}
		var paid int64
		var number int64
		var code string
		if err := tx.QueryRow(ctx, `SELECT (SELECT sum(paid) FROM restaurant_orders WHERE id IN ($1, $2)), o.number, st.code
			FROM restaurant_orders o JOIN stores st ON st.id = o.store_id WHERE o.id = $1`, orderID, otherID).Scan(&paid, &number, &code); err != nil {
			return err
		}
		if paid > 0 {
			return apperr.Invalidf("status", "payments were taken")
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_order_lines SET order_id = $1,
			position = position + (SELECT COALESCE(max(position), -1) + 1 FROM restaurant_order_lines WHERE order_id = $1)
			WHERE order_id = $2`, orderID, otherID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_kots SET order_id = $1 WHERE order_id = $2`, orderID, otherID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET parent_id = $1 WHERE parent_id = $2`, orderID, otherID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET covers = LEAST(covers + (SELECT covers FROM restaurant_orders WHERE id = $2), 200)
			WHERE id = $1`, orderID, otherID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET status = 'cancelled', merged_into = $1, cancel_reason = $3, subtotal = 0,
			discount = 0, tax = 0, charges = 0, round_off = 0, total = 0, closed_at = now(), updated_at = now() WHERE id = $2`,
			orderID, otherID, fmt.Sprintf("Merged into %s-%04d", code, number)); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM restaurant_order_charges WHERE order_id = $1`, otherID); err != nil {
			return err
		}
		return s.recalc(ctx, tx, orderID)
	})
	if err != nil {
		return Order{}, err
	}
	return s.order(ctx, s.pool, storeID, orderID)
}
