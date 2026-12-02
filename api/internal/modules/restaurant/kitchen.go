package restaurant

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Central kitchen: an outlet marked as one (settings centralKitchen) makes food for the business's other outlets.
//
//	outlet: indent (requested) → kitchen: approve (quantities) or reject → production (prep items, the usual
//	production entry) → dispatch (a transfer: the kitchen's stock goes down) → outlet: receive (what arrived; its
//	stock goes up, discrepancies are audited).
//
// Ingredient costs are business-wide, so stock keeps its cost when it moves; each transfer line keeps the cost it
// left at, and the transfer its value sent and received.
//
// Permissions: the outlet side (indents, receiving) is the core store relation can_purchase, like goods received
// from suppliers; the kitchen side (reviewing indents, dispatching) is can_run_outlet, the restaurant's stock
// permission that production already uses.

func indentNo(code string, n int64) string   { return fmt.Sprintf("%s/IND/%05d", code, n) }
func transferNo(code string, n int64) string { return fmt.Sprintf("%s/TR/%05d", code, n) }

// KitchenRef is a central kitchen an outlet can ask.
type KitchenRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Code string `json:"code"`
}

// Kitchens lists the business's central kitchens other than this outlet.
func (s *Service) Kitchens(ctx context.Context, userID, storeID string) ([]KitchenRef, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT k.id, k.name, k.code FROM stores o JOIN stores k ON k.business_id = o.business_id AND k.id <> o.id
		JOIN restaurant_settings rs ON rs.store_id = k.id AND rs.central_kitchen WHERE o.id = $1 ORDER BY k.name`, storeID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (KitchenRef, error) {
		var k KitchenRef
		return k, r.Scan(&k.ID, &k.Name, &k.Code)
	})
}

type IndentLine struct {
	IngredientID string   `json:"ingredientId"`
	Name         string   `json:"name"`
	Unit         string   `json:"unit"`
	Prep         bool     `json:"prep"` // made at the kitchen with a production entry
	Requested    float64  `json:"requested"`
	Approved     *float64 `json:"approved"`
	KitchenStock float64  `json:"kitchenStock"` // on hand at the kitchen now
}

type Indent struct {
	ID         string       `json:"id"`
	Number     int64        `json:"number"`
	IndentNo   string       `json:"indentNo"`
	Store      KitchenRef   `json:"store"`   // the outlet asking
	Kitchen    KitchenRef   `json:"kitchen"` // the central kitchen
	Status     string       `json:"status"`  // requested | approved | rejected | dispatched | received | cancelled
	NeededBy   *string      `json:"neededBy"`
	Note       string       `json:"note"`
	Reply      string       `json:"reply"`
	TransferID *string      `json:"transferId"`
	Lines      []IndentLine `json:"lines"`
	CreatedAt  time.Time    `json:"createdAt"`
	UpdatedAt  time.Time    `json:"updatedAt"`
}

type QtyLineInput struct {
	IngredientID string  `json:"ingredientId"`
	Quantity     float64 `json:"quantity"`
	Note         string  `json:"note"` // receiving: why a different quantity arrived
}

type IndentInput struct {
	KitchenID string         `json:"kitchenId"`
	NeededBy  *string        `json:"neededBy"` // YYYY-MM-DD
	Note      string         `json:"note"`
	Lines     []QtyLineInput `json:"lines"`
}

// cleanQtyLines checks ingredient IDs (once each) and quantities (> 0, or ≥ 0 when zeroOK) and returns thousandths.
func cleanQtyLines(lines []QtyLineInput, zeroOK bool) (map[string]int64, []string, error) {
	if len(lines) == 0 || len(lines) > 200 {
		return nil, nil, apperr.Invalidf("lines", "1–200 ingredients")
	}
	out, order := map[string]int64{}, []string{}
	for i, l := range lines {
		f := fmt.Sprintf("lines[%d]", i)
		id := strings.ToLower(l.IngredientID)
		if _, dup := out[id]; !apperr.IsUUID(id) || dup {
			return nil, nil, apperr.Invalidf(f+".ingredientId", "unknown ingredient, or listed twice")
		}
		m, ok := qty.ToMilli(l.Quantity)
		if !ok || m < 0 || (m == 0 && !zeroOK) {
			return nil, nil, apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
		}
		out[id] = m
		order = append(order, id)
	}
	return out, order, nil
}

const indentSelect = `SELECT i.id, i.number, so.id, so.name, so.code, k.id, k.name, k.code, i.status, to_char(i.needed_by, 'YYYY-MM-DD'), i.note,
	i.reply, (SELECT t.id FROM restaurant_kitchen_transfers t WHERE t.indent_id = i.id), i.created_at, i.updated_at
	FROM restaurant_indents i JOIN stores so ON so.id = i.store_id JOIN stores k ON k.id = i.kitchen_id`

func (s *Service) indents(ctx context.Context, where string, args ...any) ([]Indent, error) {
	rows, err := s.pool.Query(ctx, indentSelect+` WHERE `+where+` ORDER BY i.created_at DESC LIMIT 200`, args...)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Indent, error) {
		var in Indent
		err := r.Scan(&in.ID, &in.Number, &in.Store.ID, &in.Store.Name, &in.Store.Code, &in.Kitchen.ID, &in.Kitchen.Name, &in.Kitchen.Code,
			&in.Status, &in.NeededBy, &in.Note, &in.Reply, &in.TransferID, &in.CreatedAt, &in.UpdatedAt)
		in.IndentNo, in.Lines = indentNo(in.Store.Code, in.Number), []IndentLine{}
		return in, err
	})
	if err != nil || len(list) == 0 {
		return list, err
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i, in := range list {
		idx[in.ID], ids[i] = i, in.ID
	}
	lrows, err := s.pool.Query(ctx, `SELECT l.indent_id, l.ingredient_id, g.name, g.unit, g.prep, l.requested_milli, l.approved_milli,
		COALESCE(st.quantity_milli, 0)
		FROM restaurant_indent_lines l JOIN restaurant_indents i ON i.id = l.indent_id JOIN restaurant_ingredients g ON g.id = l.ingredient_id
		LEFT JOIN restaurant_ingredient_stock st ON st.store_id = i.kitchen_id AND st.ingredient_id = l.ingredient_id
		WHERE l.indent_id = ANY($1::uuid[]) ORDER BY l.indent_id, l.position`, ids)
	if err != nil {
		return nil, err
	}
	defer lrows.Close()
	for lrows.Next() {
		var iid string
		var l IndentLine
		var req, stock int64
		var appr *int64
		if err := lrows.Scan(&iid, &l.IngredientID, &l.Name, &l.Unit, &l.Prep, &req, &appr, &stock); err != nil {
			return nil, err
		}
		l.Requested, l.KitchenStock = qty.FromMilli(req), qty.FromMilli(stock)
		if appr != nil {
			v := qty.FromMilli(*appr)
			l.Approved = &v
		}
		list[idx[iid]].Lines = append(list[idx[iid]].Lines, l)
	}
	return list, lrows.Err()
}

func (s *Service) indent(ctx context.Context, id string) (Indent, error) {
	list, err := s.indents(ctx, `i.id = $1`, id)
	if err != nil {
		return Indent{}, err
	}
	if len(list) == 0 {
		return Indent{}, apperr.ErrNotFound
	}
	return list[0], nil
}

// CreateIndent asks a central kitchen of the business for ingredients or prep items.
func (s *Service) CreateIndent(ctx context.Context, userID, storeID string, in IndentInput) (Indent, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return Indent{}, err
	}
	lines, order, err := cleanQtyLines(in.Lines, false)
	if err != nil {
		return Indent{}, err
	}
	note, err := cleanNote(in.Note)
	if err != nil {
		return Indent{}, err
	}
	if in.NeededBy != nil && *in.NeededBy == "" {
		in.NeededBy = nil
	}
	if in.NeededBy != nil {
		if _, err := time.Parse("2006-01-02", *in.NeededBy); err != nil {
			return Indent{}, apperr.Invalidf("neededBy", "YYYY-MM-DD")
		}
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Indent{}, err
	}
	kitchenID := strings.ToLower(in.KitchenID)
	var ok bool
	if apperr.IsUUID(kitchenID) && kitchenID != storeID {
		if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM stores k JOIN restaurant_settings rs ON rs.store_id = k.id
			WHERE k.id = $1 AND k.business_id = $2 AND rs.central_kitchen)`, kitchenID, bid).Scan(&ok); err != nil {
			return Indent{}, err
		}
	}
	if !ok {
		return Indent{}, apperr.Invalidf("kitchenId", "not a central kitchen of this business")
	}
	if err := checkIngredientIDs(ctx, s.pool, bid, order); err != nil {
		return Indent{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		n, err := nextNumber(ctx, tx, storeID, "next_indent_no")
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO restaurant_indents (business_id, store_id, kitchen_id, number, needed_by, note, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, bid, storeID, kitchenID, n, in.NeededBy, note, userID).Scan(&id); err != nil {
			return err
		}
		for i, g := range order {
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_indent_lines (indent_id, ingredient_id, requested_milli, position)
				VALUES ($1, $2, $3, $4)`, id, g, lines[g], i); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Indent{}, err
	}
	return s.indent(ctx, id)
}

func checkIngredientIDs(ctx context.Context, q querier, businessID string, ids []string) error {
	var n int
	if err := q.QueryRow(ctx, `SELECT count(*) FROM restaurant_ingredients WHERE business_id = $1 AND id = ANY($2::uuid[]) AND NOT archived`,
		businessID, ids).Scan(&n); err != nil {
		return err
	}
	if n != len(ids) {
		return apperr.Invalidf("lines", "unknown ingredient")
	}
	return nil
}

// Indents lists an outlet's indents: "outgoing" (what it asked for; can_purchase) or "incoming" (asked of this
// central kitchen; can_run_outlet). status "" = all.
func (s *Service) Indents(ctx context.Context, userID, storeID, direction, status string) ([]Indent, error) {
	switch direction {
	case "", "outgoing":
		if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
			return nil, err
		}
		return s.indents(ctx, `i.store_id = $1 AND ($2 = '' OR i.status = $2)`, storeID, status)
	case "incoming":
		if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
			return nil, err
		}
		return s.indents(ctx, `i.kitchen_id = $1 AND ($2 = '' OR i.status = $2)`, storeID, status)
	}
	return nil, apperr.Invalidf("direction", "outgoing or incoming")
}

// indentFor finds an indent of this outlet (as the one asking or the kitchen) and checks the caller's side.
func (s *Service) indentFor(ctx context.Context, userID, storeID, id string) (Indent, error) {
	if !apperr.IsUUID(id) {
		return Indent{}, apperr.ErrNotFound
	}
	in, err := s.indent(ctx, strings.ToLower(id))
	if err != nil {
		return in, err
	}
	switch storeID {
	case in.Store.ID:
		err = s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID)
	case in.Kitchen.ID:
		err = s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID)
	default:
		err = apperr.ErrNotFound
	}
	return in, err
}

func (s *Service) Indent(ctx context.Context, userID, storeID, id string) (Indent, error) {
	return s.indentFor(ctx, userID, storeID, id)
}

type IndentReview struct {
	Approve bool           `json:"approve"`
	Lines   []QtyLineInput `json:"lines"` // approved quantities (0 = none); omitted = as requested
	Reply   string         `json:"reply"`
}

// ReviewIndent is the kitchen approving (with the quantities it will send) or rejecting a requested indent.
func (s *Service) ReviewIndent(ctx context.Context, userID, kitchenID, id string, in IndentReview) (Indent, error) {
	ind, err := s.indentFor(ctx, userID, kitchenID, id)
	if err != nil {
		return Indent{}, err
	}
	if ind.Kitchen.ID != kitchenID {
		return Indent{}, apperr.ErrNotFound
	}
	reply, err := cleanText("reply", in.Reply, 300)
	if err != nil {
		return Indent{}, err
	}
	var approved map[string]int64
	if in.Approve && len(in.Lines) > 0 {
		if approved, _, err = cleanQtyLines(in.Lines, true); err != nil {
			return Indent{}, err
		}
		for g := range approved {
			found := false
			for _, l := range ind.Lines {
				found = found || l.IngredientID == g
			}
			if !found {
				return Indent{}, apperr.Invalidf("lines", "only what the outlet asked for")
			}
		}
	}
	if !in.Approve && reply == "" {
		return Indent{}, apperr.Invalidf("reply", "say why it is rejected")
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var status string
		if err := tx.QueryRow(ctx, `SELECT status FROM restaurant_indents WHERE id = $1 FOR UPDATE`, ind.ID).Scan(&status); err != nil {
			return err
		}
		if status != "requested" {
			return &apperr.Conflict{Field: "status", Message: "this indent was " + status}
		}
		if !in.Approve {
			_, err := tx.Exec(ctx, `UPDATE restaurant_indents SET status = 'rejected', reply = $2, approved_by = $3, updated_at = now()
				WHERE id = $1`, ind.ID, reply, userID)
			return err
		}
		if approved == nil {
			_, err = tx.Exec(ctx, `UPDATE restaurant_indent_lines SET approved_milli = requested_milli WHERE indent_id = $1`, ind.ID)
		} else {
			for _, l := range ind.Lines {
				m, ok := approved[l.IngredientID]
				if !ok {
					m, _ = qty.ToMilli(l.Requested)
				}
				if _, err = tx.Exec(ctx, `UPDATE restaurant_indent_lines SET approved_milli = $3 WHERE indent_id = $1 AND ingredient_id = $2`,
					ind.ID, l.IngredientID, m); err != nil {
					return err
				}
			}
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE restaurant_indents SET status = 'approved', reply = $2, approved_by = $3, updated_at = now()
			WHERE id = $1`, ind.ID, reply, userID)
		return err
	})
	if err != nil {
		return Indent{}, err
	}
	return s.indent(ctx, ind.ID)
}

// CancelIndent withdraws an indent the kitchen hasn't dispatched (the outlet that asked).
func (s *Service) CancelIndent(ctx context.Context, userID, storeID, id string) (Indent, error) {
	ind, err := s.indentFor(ctx, userID, storeID, id)
	if err != nil {
		return Indent{}, err
	}
	if ind.Store.ID != storeID {
		return Indent{}, apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `UPDATE restaurant_indents SET status = 'cancelled', updated_at = now() WHERE id = $1
		AND status IN ('requested', 'approved')`, ind.ID)
	if err != nil {
		return Indent{}, err
	}
	if tag.RowsAffected() == 0 {
		return Indent{}, &apperr.Conflict{Field: "status", Message: "this indent was " + ind.Status}
	}
	return s.indent(ctx, ind.ID)
}

type TransferLine struct {
	IngredientID string   `json:"ingredientId"`
	Name         string   `json:"name"`
	Unit         string   `json:"unit"`
	Sent         float64  `json:"sent"`
	Received     *float64 `json:"received"`
	UnitCost     int64    `json:"unitCost"`
	Value        int64    `json:"value"` // sent, at cost
	Note         string   `json:"note"`
}

type KitchenTransfer struct {
	ID            string         `json:"id"`
	Number        int64          `json:"number"`
	TransferNo    string         `json:"transferNo"`
	From          KitchenRef     `json:"from"`
	To            KitchenRef     `json:"to"`
	IndentID      *string        `json:"indentId"`
	IndentNo      string         `json:"indentNo"`
	Status        string         `json:"status"` // dispatched | received
	Value         int64          `json:"value"`
	ReceivedValue int64          `json:"receivedValue"`
	Note          string         `json:"note"`
	ReceiveNote   string         `json:"receiveNote"`
	Discrepancy   bool           `json:"discrepancy"` // something arrived in a different quantity
	Lines         []TransferLine `json:"lines"`
	CreatedAt     time.Time      `json:"createdAt"`
	ReceivedAt    *time.Time     `json:"receivedAt"`
}

const transferSelect = `SELECT t.id, t.number, f.id, f.name, f.code, d.id, d.name, d.code, t.indent_id, COALESCE(so.code, ''), i.number,
	t.status, t.value, t.received_value, t.note, t.receive_note, t.created_at, t.received_at
	FROM restaurant_kitchen_transfers t JOIN stores f ON f.id = t.from_store_id JOIN stores d ON d.id = t.to_store_id
	LEFT JOIN restaurant_indents i ON i.id = t.indent_id LEFT JOIN stores so ON so.id = i.store_id`

func (s *Service) transfers(ctx context.Context, where string, args ...any) ([]KitchenTransfer, error) {
	rows, err := s.pool.Query(ctx, transferSelect+` WHERE `+where+` ORDER BY t.created_at DESC LIMIT 200`, args...)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (KitchenTransfer, error) {
		var t KitchenTransfer
		var indentCode string
		var indentNumber *int64
		err := r.Scan(&t.ID, &t.Number, &t.From.ID, &t.From.Name, &t.From.Code, &t.To.ID, &t.To.Name, &t.To.Code, &t.IndentID, &indentCode,
			&indentNumber, &t.Status, &t.Value, &t.ReceivedValue, &t.Note, &t.ReceiveNote, &t.CreatedAt, &t.ReceivedAt)
		t.TransferNo, t.Lines = transferNo(t.From.Code, t.Number), []TransferLine{}
		if indentNumber != nil {
			t.IndentNo = indentNo(indentCode, *indentNumber)
		}
		return t, err
	})
	if err != nil || len(list) == 0 {
		return list, err
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i, t := range list {
		idx[t.ID], ids[i] = i, t.ID
	}
	lrows, err := s.pool.Query(ctx, `SELECT l.transfer_id, l.ingredient_id, g.name, g.unit, l.sent_milli, l.received_milli, l.unit_cost, l.note
		FROM restaurant_kitchen_transfer_lines l JOIN restaurant_ingredients g ON g.id = l.ingredient_id
		WHERE l.transfer_id = ANY($1::uuid[]) ORDER BY l.transfer_id, l.position`, ids)
	if err != nil {
		return nil, err
	}
	defer lrows.Close()
	for lrows.Next() {
		var tid string
		var l TransferLine
		var sent int64
		var recv *int64
		if err := lrows.Scan(&tid, &l.IngredientID, &l.Name, &l.Unit, &sent, &recv, &l.UnitCost, &l.Note); err != nil {
			return nil, err
		}
		l.Sent, l.Value = qty.FromMilli(sent), qty.Amount(l.UnitCost, sent)
		t := &list[idx[tid]]
		if recv != nil {
			v := qty.FromMilli(*recv)
			l.Received = &v
			t.Discrepancy = t.Discrepancy || *recv != sent
		}
		t.Lines = append(t.Lines, l)
	}
	return list, lrows.Err()
}

func (s *Service) transfer(ctx context.Context, id string) (KitchenTransfer, error) {
	list, err := s.transfers(ctx, `t.id = $1`, id)
	if err != nil {
		return KitchenTransfer{}, err
	}
	if len(list) == 0 {
		return KitchenTransfer{}, apperr.ErrNotFound
	}
	return list[0], nil
}

// Transfers lists an outlet's kitchen transfers: "outgoing" (dispatched from this kitchen; can_run_outlet) or
// "incoming" (to this outlet; can_purchase). status "" = all.
func (s *Service) Transfers(ctx context.Context, userID, storeID, direction, status string) ([]KitchenTransfer, error) {
	switch direction {
	case "", "incoming":
		if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
			return nil, err
		}
		return s.transfers(ctx, `t.to_store_id = $1 AND ($2 = '' OR t.status = $2)`, storeID, status)
	case "outgoing":
		if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
			return nil, err
		}
		return s.transfers(ctx, `t.from_store_id = $1 AND ($2 = '' OR t.status = $2)`, storeID, status)
	}
	return nil, apperr.Invalidf("direction", "outgoing or incoming")
}

func (s *Service) transferFor(ctx context.Context, userID, storeID, id string) (KitchenTransfer, error) {
	if !apperr.IsUUID(id) {
		return KitchenTransfer{}, apperr.ErrNotFound
	}
	t, err := s.transfer(ctx, strings.ToLower(id))
	if err != nil {
		return t, err
	}
	switch storeID {
	case t.To.ID:
		err = s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID)
	case t.From.ID:
		err = s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID)
	default:
		err = apperr.ErrNotFound
	}
	return t, err
}

func (s *Service) Transfer(ctx context.Context, userID, storeID, id string) (KitchenTransfer, error) {
	return s.transferFor(ctx, userID, storeID, id)
}

type DispatchInput struct {
	IndentID  string         `json:"indentId"`  // an approved indent: sends to its outlet
	ToStoreID string         `json:"toStoreId"` // without an indent
	Note      string         `json:"note"`
	Lines     []QtyLineInput `json:"lines"` // with an indent, omitted = the approved quantities
}

// Dispatch sends stock from this central kitchen to another outlet of the business: the kitchen's stock goes down
// now (at today's cost); the outlet's goes up when it receives.
func (s *Service) Dispatch(ctx context.Context, userID, kitchenID string, in DispatchInput) (KitchenTransfer, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, kitchenID); err != nil {
		return KitchenTransfer{}, err
	}
	note, err := cleanNote(in.Note)
	if err != nil {
		return KitchenTransfer{}, err
	}
	var lines map[string]int64
	var order []string
	if len(in.Lines) > 0 || in.IndentID == "" {
		if lines, order, err = cleanQtyLines(in.Lines, false); err != nil {
			return KitchenTransfer{}, err
		}
	}
	bid, err := s.biz.StoreBusiness(ctx, kitchenID)
	if err != nil {
		return KitchenTransfer{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var central bool
		var code string
		if err := tx.QueryRow(ctx, `SELECT st.code, COALESCE(rs.central_kitchen, false) FROM stores st
			LEFT JOIN restaurant_settings rs ON rs.store_id = st.id WHERE st.id = $1`, kitchenID).Scan(&code, &central); err != nil {
			return err
		}
		if !central {
			return apperr.Invalidf("storeId", "mark this outlet as a central kitchen first (outlet settings)")
		}
		var indent *string
		to := strings.ToLower(in.ToStoreID)
		if in.IndentID != "" {
			iid := strings.ToLower(in.IndentID)
			if !apperr.IsUUID(iid) {
				return apperr.Invalidf("indentId", "not an indent to this kitchen")
			}
			var status, from string
			err := tx.QueryRow(ctx, `SELECT status, store_id FROM restaurant_indents WHERE id = $1 AND kitchen_id = $2 FOR UPDATE`,
				iid, kitchenID).Scan(&status, &from)
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.Invalidf("indentId", "not an indent to this kitchen")
			}
			if err != nil {
				return err
			}
			if status != "approved" {
				return &apperr.Conflict{Field: "indentId", Message: "approve the indent first (it is " + status + ")"}
			}
			indent, to = &iid, from
			if lines == nil {
				rows, err := tx.Query(ctx, `SELECT ingredient_id, approved_milli FROM restaurant_indent_lines WHERE indent_id = $1
					AND approved_milli > 0 ORDER BY position`, iid)
				if err != nil {
					return err
				}
				lines = map[string]int64{}
				for rows.Next() {
					var g string
					var m int64
					if err := rows.Scan(&g, &m); err != nil {
						rows.Close()
						return err
					}
					lines[g] = m
					order = append(order, g)
				}
				rows.Close()
				if err := rows.Err(); err != nil {
					return err
				}
				if len(order) == 0 {
					return apperr.Invalidf("lines", "nothing approved to send")
				}
			}
			if _, err := tx.Exec(ctx, `UPDATE restaurant_indents SET status = 'dispatched', updated_at = now() WHERE id = $1`, iid); err != nil {
				return err
			}
		}
		var ok bool
		if apperr.IsUUID(to) && to != kitchenID {
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM stores WHERE id = $1 AND business_id = $2)`, to, bid).Scan(&ok); err != nil {
				return err
			}
		}
		if !ok {
			return apperr.Invalidf("toStoreId", "another outlet of this business")
		}
		if err := checkIngredientIDs(ctx, tx, bid, order); err != nil {
			return err
		}
		n, err := nextNumber(ctx, tx, kitchenID, "next_transfer_no")
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO restaurant_kitchen_transfers (business_id, from_store_id, to_store_id, indent_id, number, note,
			dispatched_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, bid, kitchenID, to, indent, n, note, userID).Scan(&id); err != nil {
			return err
		}
		ref := transferNo(code, n)
		var value int64
		for i, g := range order {
			var cost int64
			if err := tx.QueryRow(ctx, `SELECT cost FROM restaurant_ingredients WHERE id = $1`, g).Scan(&cost); err != nil {
				return err
			}
			value += qty.Amount(cost, lines[g])
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_kitchen_transfer_lines (transfer_id, ingredient_id, sent_milli, unit_cost, position)
				VALUES ($1, $2, $3, $4, $5)`, id, g, lines[g], cost, i); err != nil {
				return err
			}
			if err := moveStock(ctx, tx, kitchenID, bid, g, -lines[g], "transfer_out", ref, userID); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE restaurant_kitchen_transfers SET value = $2 WHERE id = $1`, id, value)
		return err
	})
	if pk, ok := apperr.UniqueViolation(err); ok && pk == "restaurant_kitchen_transfers_indent_key" {
		return KitchenTransfer{}, &apperr.Conflict{Field: "indentId", Message: "this indent was dispatched already"}
	}
	if err != nil {
		return KitchenTransfer{}, err
	}
	s.stockChanged(ctx, kitchenID)
	return s.transfer(ctx, id)
}

type ReceiveInput struct {
	Lines []QtyLineInput `json:"lines"` // what arrived (0 = nothing); omitted lines arrived as sent
	Note  string         `json:"note"`
}

// ReceiveTransfer records what arrived at the outlet: its stock goes up by that. A different quantity than sent
// (spilt, short, extra) is a discrepancy: it is kept per line with its note and audited at cost.
func (s *Service) ReceiveTransfer(ctx context.Context, userID, storeID, id string, in ReceiveInput) (KitchenTransfer, error) {
	t, err := s.transferFor(ctx, userID, storeID, id)
	if err != nil {
		return KitchenTransfer{}, err
	}
	if t.To.ID != storeID {
		return KitchenTransfer{}, apperr.ErrNotFound
	}
	note, err := cleanNote(in.Note)
	if err != nil {
		return KitchenTransfer{}, err
	}
	got := map[string]int64{}
	notes := map[string]string{}
	if len(in.Lines) > 0 {
		if got, _, err = cleanQtyLines(in.Lines, true); err != nil {
			return KitchenTransfer{}, err
		}
		for i, l := range in.Lines {
			if notes[strings.ToLower(l.IngredientID)], err = cleanText(fmt.Sprintf("lines[%d].note", i), l.Note, 200); err != nil {
				return KitchenTransfer{}, err
			}
		}
	}
	for g := range got {
		found := false
		for _, l := range t.Lines {
			found = found || l.IngredientID == g
		}
		if !found {
			return KitchenTransfer{}, apperr.Invalidf("lines", "only what was sent")
		}
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return KitchenTransfer{}, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var status string
		if err := tx.QueryRow(ctx, `SELECT status FROM restaurant_kitchen_transfers WHERE id = $1 FOR UPDATE`, t.ID).Scan(&status); err != nil {
			return err
		}
		if status != "dispatched" {
			return &apperr.Conflict{Field: "status", Message: "this transfer was received already"}
		}
		var received, short int64
		var diffs []string
		for _, l := range t.Lines {
			sent, _ := qty.ToMilli(l.Sent)
			m, ok := got[l.IngredientID]
			if !ok {
				m = sent
			}
			received += qty.Amount(l.UnitCost, m)
			if m != sent {
				short += qty.Amount(l.UnitCost, sent-m)
				diffs = append(diffs, fmt.Sprintf("%s %v of %v %s", l.Name, qty.FromMilli(m), l.Sent, l.Unit))
			}
			if _, err := tx.Exec(ctx, `UPDATE restaurant_kitchen_transfer_lines SET received_milli = $3, note = $4
				WHERE transfer_id = $1 AND ingredient_id = $2`, t.ID, l.IngredientID, m, notes[l.IngredientID]); err != nil {
				return err
			}
			if err := moveStock(ctx, tx, storeID, bid, l.IngredientID, m, "transfer_in", t.TransferNo, userID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_kitchen_transfers SET status = 'received', received_value = $2, receive_note = $3,
			received_by = $4, received_at = now() WHERE id = $1`, t.ID, received, note, userID); err != nil {
			return err
		}
		if t.IndentID != nil {
			if _, err := tx.Exec(ctx, `UPDATE restaurant_indents SET status = 'received', updated_at = now() WHERE id = $1`, *t.IndentID); err != nil {
				return err
			}
		}
		if len(diffs) == 0 {
			return nil
		}
		detail := t.TransferNo + " received: " + strings.Join(diffs, ", ")
		if note != "" {
			detail += " (" + note + ")"
		}
		return s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID,
			Action: "restaurant.transfer_discrepancy", RefModule: ID, RefID: t.ID, Amount: short, Detail: detail})
	})
	if err != nil {
		return KitchenTransfer{}, err
	}
	s.stockChanged(ctx, storeID)
	return s.transfer(ctx, t.ID)
}
