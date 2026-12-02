package restaurant

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Prep (semi-finished) items and their production, wastage with reasons, and the day-end stock count.

func (in *Ingredient) cleanPrep() (int64, error) {
	if !in.Prep {
		if len(in.PrepRecipe) > 0 {
			return 0, apperr.Invalidf("prepRecipe", "only prep items have a recipe")
		}
		return 0, nil
	}
	y, ok := qty.ToMilli(in.Yield)
	if !ok || y <= 0 {
		return 0, apperr.Invalidf("yield", "how much one batch makes (more than 0)")
	}
	if len(in.PrepRecipe) == 0 || len(in.PrepRecipe) > 50 {
		return 0, apperr.Invalidf("prepRecipe", "1–50 ingredients")
	}
	seen := map[string]bool{}
	for i, r := range in.PrepRecipe {
		f := fmt.Sprintf("prepRecipe[%d]", i)
		id := strings.ToLower(r.IngredientID)
		if !apperr.IsUUID(id) || seen[id] || id == strings.ToLower(in.ID) {
			return 0, apperr.Invalidf(f+".ingredientId", "unknown ingredient, listed twice, or itself")
		}
		seen[id] = true
		if m, ok := qty.ToMilli(r.Quantity); !ok || m <= 0 {
			return 0, apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
		}
	}
	return y, nil
}

func (s *Service) savePrepLines(ctx context.Context, businessID string, in Ingredient) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM restaurant_prep_lines WHERE prep_id = $1`, in.ID); err != nil {
			return err
		}
		for i, r := range in.PrepRecipe {
			m, _ := qty.ToMilli(r.Quantity)
			tag, err := tx.Exec(ctx, `INSERT INTO restaurant_prep_lines (prep_id, ingredient_id, business_id, quantity_milli)
				SELECT $1, g.id, $2, $4 FROM restaurant_ingredients g WHERE g.id = $3 AND g.business_id = $2 AND NOT g.archived`,
				in.ID, businessID, strings.ToLower(r.IngredientID), m)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return apperr.Invalidf(fmt.Sprintf("prepRecipe[%d].ingredientId", i), "unknown ingredient")
			}
		}
		return nil
	})
}

// Production is a batch of a prep item made at an outlet.
type Production struct {
	ID           string    `json:"id"`
	IngredientID string    `json:"ingredientId"`
	Name         string    `json:"name"`
	Unit         string    `json:"unit"`
	Quantity     float64   `json:"quantity"`
	Cost         int64     `json:"cost"` // of what it used
	Note         string    `json:"note"`
	CreatedAt    time.Time `json:"createdAt"`
}

type ProductionInput struct {
	IngredientID string  `json:"ingredientId"`
	Quantity     float64 `json:"quantity"` // made, in the prep item's unit
	Note         string  `json:"note"`
}

// Produce records making a prep item: its inputs leave stock in proportion to its batch yield, the made quantity
// joins stock, and its cost per unit becomes the inputs' cost over the quantity made.
func (s *Service) Produce(ctx context.Context, userID, storeID string, in ProductionInput) (Production, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return Production{}, err
	}
	if !apperr.IsUUID(in.IngredientID) {
		return Production{}, apperr.Invalidf("ingredientId", "unknown prep item")
	}
	made, ok := qty.ToMilli(in.Quantity)
	if !ok || made <= 0 {
		return Production{}, apperr.Invalidf("quantity", "more than 0, up to 3 decimals")
	}
	note, err := cleanNote(in.Note)
	if err != nil {
		return Production{}, err
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Production{}, err
	}
	prepID := strings.ToLower(in.IngredientID)
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var yield int64
		var prep bool
		err := tx.QueryRow(ctx, `SELECT prep, yield_milli FROM restaurant_ingredients WHERE id = $1 AND business_id = $2 AND NOT archived
			FOR UPDATE`, prepID, bid).Scan(&prep, &yield)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && (!prep || yield <= 0)) {
			return apperr.Invalidf("ingredientId", "not a prep item with a recipe")
		}
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT p.ingredient_id, p.quantity_milli, g.cost FROM restaurant_prep_lines p
			JOIN restaurant_ingredients g ON g.id = p.ingredient_id WHERE p.prep_id = $1 ORDER BY p.ingredient_id`, prepID)
		if err != nil {
			return err
		}
		type input struct {
			id         string
			milli, per int64
		}
		inputs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (input, error) {
			var i input
			return i, r.Scan(&i.id, &i.milli, &i.per)
		})
		if err != nil {
			return err
		}
		if len(inputs) == 0 {
			return apperr.Invalidf("ingredientId", "give the prep item a recipe first")
		}
		var cost int64
		ref := "production"
		for _, i := range inputs {
			used := money.DivRound(i.milli*made, yield)
			cost += qty.Amount(i.per, used)
			if err := moveStock(ctx, tx, storeID, bid, i.id, -used, "production_use", ref, userID); err != nil {
				return err
			}
		}
		if err := moveStock(ctx, tx, storeID, bid, prepID, made, "production", ref, userID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_ingredients SET cost = $2, updated_at = now() WHERE id = $1`,
			prepID, money.DivRound(cost*1000, made)); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `INSERT INTO restaurant_production (store_id, ingredient_id, quantity_milli, cost, note, user_id)
			VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, storeID, prepID, made, cost, note, userID).Scan(&id)
	})
	if err != nil {
		return Production{}, err
	}
	s.stockChanged(ctx, storeID)
	list, err := s.productions(ctx, storeID, `p.id = $2`, id)
	if err != nil || len(list) == 0 {
		return Production{}, err
	}
	return list[0], nil
}

func (s *Service) productions(ctx context.Context, storeID, where string, args ...any) ([]Production, error) {
	rows, err := s.pool.Query(ctx, `SELECT p.id, p.ingredient_id, g.name, g.unit, p.quantity_milli, p.cost, p.note, p.created_at
		FROM restaurant_production p JOIN restaurant_ingredients g ON g.id = p.ingredient_id
		WHERE p.store_id = $1 AND `+where+` ORDER BY p.created_at DESC LIMIT 200`, append([]any{storeID}, args...)...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Production, error) {
		var p Production
		var m int64
		err := r.Scan(&p.ID, &p.IngredientID, &p.Name, &p.Unit, &m, &p.Cost, &p.Note, &p.CreatedAt)
		p.Quantity = qty.FromMilli(m)
		return p, err
	})
}

// Productions lists an outlet's production entries of a day (date "" = today).
func (s *Service) Productions(ctx context.Context, userID, storeID, date string) ([]Production, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return nil, err
	}
	from, to, _, err := s.day(ctx, storeID, date)
	if err != nil {
		return nil, err
	}
	return s.productions(ctx, storeID, `p.created_at >= $2 AND p.created_at < $3`, from, to)
}

var wasteReasons = map[string]bool{"spoiled": true, "expired": true, "overcooked": true, "dropped": true, "returned": true,
	"staff_meal": true, "other": true}

type WastageInput struct {
	IngredientID string  `json:"ingredientId"` // an ingredient, or
	ItemID       string  `json:"itemId"`       // a dish (its recipe is written off)
	Quantity     float64 `json:"quantity"`
	Reason       string  `json:"reason"` // spoiled | expired | overcooked | dropped | returned | staff_meal | other
	Note         string  `json:"note"`
}

type Wastage struct {
	ID           string    `json:"id"`
	IngredientID *string   `json:"ingredientId"`
	ItemID       *string   `json:"itemId"`
	Name         string    `json:"name"`
	Quantity     float64   `json:"quantity"`
	Reason       string    `json:"reason"`
	Cost         int64     `json:"cost"`
	Note         string    `json:"note"`
	CreatedAt    time.Time `json:"createdAt"`
}

// Waste writes off an ingredient or a dish (its recipe's ingredients) with a reason, at cost; audited.
func (s *Service) Waste(ctx context.Context, userID, storeID string, in WastageInput) (Wastage, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return Wastage{}, err
	}
	if (in.IngredientID == "") == (in.ItemID == "") {
		return Wastage{}, apperr.Invalidf("ingredientId", "an ingredient or a dish")
	}
	if !wasteReasons[in.Reason] {
		return Wastage{}, apperr.Invalidf("reason", "spoiled, expired, overcooked, dropped, returned, staff_meal or other")
	}
	m, ok := qty.ToMilli(in.Quantity)
	if !ok || m <= 0 {
		return Wastage{}, apperr.Invalidf("quantity", "more than 0, up to 3 decimals")
	}
	note, err := cleanNote(in.Note)
	if err != nil {
		return Wastage{}, err
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Wastage{}, err
	}
	var w Wastage
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		type use struct {
			id         string
			milli, per int64
		}
		var uses []use
		var name string
		var ingredientID, itemID *string
		if in.IngredientID != "" {
			if !apperr.IsUUID(in.IngredientID) {
				return apperr.Invalidf("ingredientId", "unknown ingredient")
			}
			var per int64
			id := strings.ToLower(in.IngredientID)
			err := tx.QueryRow(ctx, `SELECT name, cost FROM restaurant_ingredients WHERE id = $1 AND business_id = $2 AND NOT archived`, id, bid).
				Scan(&name, &per)
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.Invalidf("ingredientId", "unknown ingredient")
			}
			if err != nil {
				return err
			}
			ingredientID = &id
			uses = append(uses, use{id: id, milli: m, per: per})
		} else {
			if !apperr.IsUUID(in.ItemID) {
				return apperr.Invalidf("itemId", "unknown dish")
			}
			id := strings.ToLower(in.ItemID)
			err := tx.QueryRow(ctx, `SELECT name FROM restaurant_items WHERE id = $1 AND business_id = $2`, id, bid).Scan(&name)
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.Invalidf("itemId", "unknown dish")
			}
			if err != nil {
				return err
			}
			itemID = &id
			rows, err := tx.Query(ctx, `SELECT r.ingredient_id, r.quantity_milli, g.cost FROM restaurant_recipe_lines r
				JOIN restaurant_ingredients g ON g.id = r.ingredient_id WHERE r.item_id = $1 ORDER BY r.ingredient_id`, id)
			if err != nil {
				return err
			}
			uses, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (use, error) {
				var u use
				err := r.Scan(&u.id, &u.milli, &u.per)
				u.milli = money.DivRound(u.milli*m, 1000)
				return u, err
			})
			if err != nil {
				return err
			}
		}
		var cost int64
		for _, u := range uses {
			cost += qty.Amount(u.per, u.milli)
			if err := moveStock(ctx, tx, storeID, bid, u.id, -u.milli, "waste", in.Reason+": "+name, userID); err != nil {
				return err
			}
		}
		if err := tx.QueryRow(ctx, `INSERT INTO restaurant_wastage (store_id, ingredient_id, item_id, name, quantity_milli, reason, cost, note, user_id)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, created_at`, storeID, ingredientID, itemID, name, m, in.Reason, cost,
			note, userID).Scan(&w.ID, &w.CreatedAt); err != nil {
			return err
		}
		w.IngredientID, w.ItemID, w.Name, w.Quantity, w.Reason, w.Cost, w.Note = ingredientID, itemID, name, qty.FromMilli(m), in.Reason, cost, note
		return s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, Action: "restaurant.waste",
			RefModule: ID, RefID: w.ID, Amount: cost, Detail: fmt.Sprintf("%s × %v: %s", name, qty.FromMilli(m), in.Reason)})
	})
	if err != nil {
		return Wastage{}, err
	}
	s.stockChanged(ctx, storeID)
	return w, nil
}

type WasteBucket struct {
	Key   string `json:"key"`
	Count int    `json:"count"`
	Cost  int64  `json:"cost"`
}

// WastageReport is what an outlet threw away over [from, to] (dates in its time zone), by reason and by item.
type WastageReport struct {
	From     string        `json:"from"`
	To       string        `json:"to"`
	Cost     int64         `json:"cost"`
	ByReason []WasteBucket `json:"byReason"`
	ByItem   []WasteBucket `json:"byItem"`
	Entries  []Wastage     `json:"entries"`
}

func (s *Service) WastageReport(ctx context.Context, userID, storeID, fromDate, toDate string) (WastageReport, error) {
	if err := s.biz.RequireStore(ctx, userID, CanViewRestaurantReports, storeID); err != nil {
		return WastageReport{}, err
	}
	from, _, fd, err := s.day(ctx, storeID, fromDate)
	if err != nil {
		return WastageReport{}, err
	}
	if toDate == "" {
		toDate = fd
	}
	_, to, td, err := s.day(ctx, storeID, toDate)
	if err != nil {
		return WastageReport{}, err
	}
	if !from.Before(to) || to.Sub(from) > 370*24*time.Hour {
		return WastageReport{}, apperr.Invalidf("to", "on or after from, at most a year")
	}
	r := WastageReport{From: fd, To: td, ByReason: []WasteBucket{}, ByItem: []WasteBucket{}}
	rows, err := s.pool.Query(ctx, `SELECT id, ingredient_id, item_id, name, quantity_milli, reason, cost, note, created_at
		FROM restaurant_wastage WHERE store_id = $1 AND created_at >= $2 AND created_at < $3 ORDER BY created_at DESC`, storeID, from, to)
	if err != nil {
		return r, err
	}
	r.Entries, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Wastage, error) {
		var w Wastage
		var m int64
		err := row.Scan(&w.ID, &w.IngredientID, &w.ItemID, &w.Name, &m, &w.Reason, &w.Cost, &w.Note, &w.CreatedAt)
		w.Quantity = qty.FromMilli(m)
		return w, err
	})
	if err != nil {
		return r, err
	}
	reason, item := map[string]int{}, map[string]int{}
	bump := func(idx map[string]int, list *[]WasteBucket, key string, cost int64) {
		i, ok := idx[key]
		if !ok {
			i = len(*list)
			idx[key] = i
			*list = append(*list, WasteBucket{Key: key})
		}
		(*list)[i].Count++
		(*list)[i].Cost += cost
	}
	for _, w := range r.Entries {
		r.Cost += w.Cost
		bump(reason, &r.ByReason, w.Reason, w.Cost)
		bump(item, &r.ByItem, w.Name, w.Cost)
	}
	return r, nil
}

type CountLineInput struct {
	IngredientID string  `json:"ingredientId"`
	Counted      float64 `json:"counted"`
}

type StockCountInput struct {
	Note  string           `json:"note"`
	Lines []CountLineInput `json:"lines"`
}

type CountLine struct {
	IngredientID string  `json:"ingredientId"`
	Name         string  `json:"name"`
	Unit         string  `json:"unit"`
	Expected     float64 `json:"expected"`
	Counted      float64 `json:"counted"`
	Variance     float64 `json:"variance"` // counted − expected
	VarianceCost int64   `json:"varianceCost"`
}

type StockCount struct {
	ID           string      `json:"id"`
	Note         string      `json:"note"`
	VarianceCost int64       `json:"varianceCost"`
	Lines        []CountLine `json:"lines"`
	CreatedAt    time.Time   `json:"createdAt"`
}

// CountStock records the day-end count: each counted ingredient's stock becomes the count, and the variance
// against what the system expected is kept (and audited at cost).
func (s *Service) CountStock(ctx context.Context, userID, storeID string, in StockCountInput) (StockCount, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return StockCount{}, err
	}
	if len(in.Lines) == 0 || len(in.Lines) > 500 {
		return StockCount{}, apperr.Invalidf("lines", "1–500 ingredients")
	}
	seen := map[string]bool{}
	for i, l := range in.Lines {
		f := fmt.Sprintf("lines[%d]", i)
		if !apperr.IsUUID(l.IngredientID) || seen[strings.ToLower(l.IngredientID)] {
			return StockCount{}, apperr.Invalidf(f+".ingredientId", "unknown ingredient, or listed twice")
		}
		seen[strings.ToLower(l.IngredientID)] = true
		if m, ok := qty.ToMilli(l.Counted); !ok || m < 0 {
			return StockCount{}, apperr.Invalidf(f+".counted", "0 or more, up to 3 decimals")
		}
	}
	note, err := cleanNote(in.Note)
	if err != nil {
		return StockCount{}, err
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return StockCount{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `INSERT INTO restaurant_stock_counts (store_id, note, user_id) VALUES ($1, $2, $3) RETURNING id`,
			storeID, note, userID).Scan(&id); err != nil {
			return err
		}
		var varianceCost int64
		for i, l := range in.Lines {
			gid := strings.ToLower(l.IngredientID)
			counted, _ := qty.ToMilli(l.Counted)
			var per int64
			err := tx.QueryRow(ctx, `SELECT cost FROM restaurant_ingredients WHERE id = $1 AND business_id = $2 AND NOT archived`, gid, bid).Scan(&per)
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.Invalidf(fmt.Sprintf("lines[%d].ingredientId", i), "unknown ingredient")
			}
			if err != nil {
				return err
			}
			var expected int64
			err = tx.QueryRow(ctx, `SELECT quantity_milli FROM restaurant_ingredient_stock WHERE store_id = $1 AND ingredient_id = $2 FOR UPDATE`,
				storeID, gid).Scan(&expected)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_stock_count_lines (count_id, ingredient_id, expected_milli, counted_milli, unit_cost)
				VALUES ($1, $2, $3, $4, $5)`, id, gid, expected, counted, per); err != nil {
				return err
			}
			if err := moveStock(ctx, tx, storeID, bid, gid, counted-expected, "count", "day-end count", userID); err != nil {
				return err
			}
			varianceCost += qty.Amount(per, counted-expected)
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_stock_counts SET variance_cost = $2 WHERE id = $1`, id, varianceCost); err != nil {
			return err
		}
		return s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, Action: "restaurant.stock_count",
			RefModule: ID, RefID: id, Amount: varianceCost, Detail: fmt.Sprintf("%d ingredients counted", len(in.Lines))})
	})
	if err != nil {
		return StockCount{}, err
	}
	s.stockChanged(ctx, storeID)
	return s.stockCount(ctx, storeID, id)
}

func (s *Service) stockCount(ctx context.Context, storeID, id string) (StockCount, error) {
	var c StockCount
	err := s.pool.QueryRow(ctx, `SELECT id, note, variance_cost, created_at FROM restaurant_stock_counts WHERE id = $1 AND store_id = $2`,
		id, storeID).Scan(&c.ID, &c.Note, &c.VarianceCost, &c.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, apperr.ErrNotFound
	}
	if err != nil {
		return c, err
	}
	rows, err := s.pool.Query(ctx, `SELECT l.ingredient_id, g.name, g.unit, l.expected_milli, l.counted_milli, l.unit_cost
		FROM restaurant_stock_count_lines l JOIN restaurant_ingredients g ON g.id = l.ingredient_id WHERE l.count_id = $1
		ORDER BY abs(l.counted_milli - l.expected_milli) * l.unit_cost DESC, g.name`, id)
	if err != nil {
		return c, err
	}
	c.Lines, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (CountLine, error) {
		var l CountLine
		var e, n, per int64
		err := r.Scan(&l.IngredientID, &l.Name, &l.Unit, &e, &n, &per)
		l.Expected, l.Counted, l.Variance, l.VarianceCost = qty.FromMilli(e), qty.FromMilli(n), qty.FromMilli(n-e), qty.Amount(per, n-e)
		return l, err
	})
	return c, err
}

func (s *Service) StockCount(ctx context.Context, userID, storeID, id string) (StockCount, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return StockCount{}, err
	}
	if !apperr.IsUUID(id) {
		return StockCount{}, apperr.ErrNotFound
	}
	return s.stockCount(ctx, storeID, id)
}

// StockCounts lists an outlet's latest counts (without lines).
func (s *Service) StockCounts(ctx context.Context, userID, storeID string) ([]StockCount, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, note, variance_cost, created_at FROM restaurant_stock_counts WHERE store_id = $1
		ORDER BY created_at DESC LIMIT 100`, storeID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (StockCount, error) {
		var c StockCount
		c.Lines = []CountLine{}
		return c, r.Scan(&c.ID, &c.Note, &c.VarianceCost, &c.CreatedAt)
	})
}
