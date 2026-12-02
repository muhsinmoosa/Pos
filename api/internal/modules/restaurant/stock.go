package restaurant

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Ingredient is a raw material (rice, chicken, oil…), measured in Unit; Cost is per unit.
type Ingredient struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Unit      string    `json:"unit"` // g | kg | ml | l | each
	Cost      int64     `json:"cost"`
	UpdatedAt time.Time `json:"updatedAt"`
	// Prep (semi-finished) items, such as a gravy several dishes use, are made in batches: one batch of Yield (in
	// Unit) uses PrepRecipe. Production entries make them; dishes use them like any ingredient.
	Prep       bool         `json:"prep"`
	Yield      float64      `json:"yield"`
	PrepRecipe []RecipeLine `json:"prepRecipe"`
}

var units = map[string]bool{"g": true, "kg": true, "ml": true, "l": true, "each": true}

func (s *Service) Ingredients(ctx context.Context, userID, businessID string) ([]Ingredient, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, name, unit, cost, updated_at, prep, yield_milli FROM restaurant_ingredients
		WHERE business_id = $1 AND NOT archived ORDER BY lower(name)`, businessID)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Ingredient, error) {
		var g Ingredient
		var y int64
		err := r.Scan(&g.ID, &g.Name, &g.Unit, &g.Cost, &g.UpdatedAt, &g.Prep, &y)
		g.Yield, g.PrepRecipe = qty.FromMilli(y), []RecipeLine{}
		return g, err
	})
	if err != nil {
		return nil, err
	}
	return out, s.loadPrepLines(ctx, out)
}

func (s *Service) loadPrepLines(ctx context.Context, list []Ingredient) error {
	idx := map[string]int{}
	ids := []string{}
	for i := range list {
		list[i].PrepRecipe = []RecipeLine{}
		if list[i].Prep {
			idx[list[i].ID] = i
			ids = append(ids, list[i].ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := s.pool.Query(ctx, `SELECT p.prep_id, g.id, g.name, g.unit, p.quantity_milli FROM restaurant_prep_lines p
		JOIN restaurant_ingredients g ON g.id = p.ingredient_id WHERE p.prep_id = ANY($1::uuid[]) ORDER BY g.name`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var pid string
		var r RecipeLine
		var m int64
		if err := rows.Scan(&pid, &r.IngredientID, &r.Name, &r.Unit, &m); err != nil {
			return err
		}
		r.Quantity = qty.FromMilli(m)
		list[idx[pid]].PrepRecipe = append(list[idx[pid]].PrepRecipe, r)
	}
	return rows.Err()
}

// SaveIngredient creates (id "") or updates an ingredient. The unit can't change once recipes use it.
func (s *Service) SaveIngredient(ctx context.Context, userID, businessID, id string, in Ingredient) (Ingredient, error) {
	if err := s.biz.RequireBusiness(ctx, userID, CanManageMenu, businessID); err != nil {
		return Ingredient{}, err
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 120 {
		return Ingredient{}, apperr.Invalidf("name", "1–120 characters")
	}
	if !units[in.Unit] {
		return Ingredient{}, apperr.Invalidf("unit", "g, kg, ml, l or each")
	}
	if in.Cost < 0 {
		return Ingredient{}, apperr.Invalidf("cost", "0 or more")
	}
	yield, err := in.cleanPrep()
	if err != nil {
		return Ingredient{}, err
	}
	if id == "" {
		err = s.pool.QueryRow(ctx, `INSERT INTO restaurant_ingredients (business_id, name, unit, cost, prep, yield_milli) VALUES ($1, $2, $3, $4, $5, $6)
			RETURNING id, updated_at`, businessID, in.Name, in.Unit, in.Cost, in.Prep, yield).Scan(&in.ID, &in.UpdatedAt)
	} else {
		if !apperr.IsUUID(id) {
			return Ingredient{}, apperr.ErrNotFound
		}
		var oldUnit string
		var used bool
		err = s.pool.QueryRow(ctx, `SELECT unit, EXISTS (SELECT 1 FROM restaurant_recipe_lines WHERE ingredient_id = $1)
			FROM restaurant_ingredients WHERE id = $1 AND business_id = $2 AND NOT archived`, id, businessID).Scan(&oldUnit, &used)
		if errors.Is(err, pgx.ErrNoRows) {
			return Ingredient{}, apperr.ErrNotFound
		}
		if err != nil {
			return Ingredient{}, err
		}
		if used && oldUnit != in.Unit {
			return Ingredient{}, apperr.Invalidf("unit", "recipes use this ingredient in "+oldUnit+": change them first")
		}
		in.ID = id
		err = s.pool.QueryRow(ctx, `UPDATE restaurant_ingredients SET name = $3, unit = $4, cost = $5, prep = $6, yield_milli = $7,
			updated_at = now() WHERE id = $1 AND business_id = $2 RETURNING updated_at`, id, businessID, in.Name, in.Unit, in.Cost,
			in.Prep, yield).Scan(&in.UpdatedAt)
	}
	if _, ok := apperr.UniqueViolation(err); ok {
		return Ingredient{}, &apperr.Conflict{Field: "name", Message: "an ingredient with this name exists"}
	}
	if err != nil {
		return Ingredient{}, err
	}
	if err := s.savePrepLines(ctx, businessID, in); err != nil {
		return Ingredient{}, err
	}
	list := []Ingredient{in}
	err = s.loadPrepLines(ctx, list)
	return list[0], err
}

// ArchiveIngredient removes an ingredient no recipe uses any more.
func (s *Service) ArchiveIngredient(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, CanManageMenu, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	var used bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM restaurant_recipe_lines WHERE ingredient_id = $1)`, id).Scan(&used); err != nil {
		return err
	}
	if used {
		return apperr.Invalidf("id", "recipes still use this ingredient")
	}
	tag, err := s.pool.Exec(ctx, `UPDATE restaurant_ingredients SET archived = true, updated_at = now()
		WHERE id = $1 AND business_id = $2 AND NOT archived`, id, businessID)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	return err
}

// StockLine is an ingredient's stock at an outlet.
type StockLine struct {
	Ingredient   Ingredient `json:"ingredient"`
	Quantity     float64    `json:"quantity"`
	ReorderLevel float64    `json:"reorderLevel"`
	Low          bool       `json:"low"`
}

// Stock lists every ingredient at an outlet (managers).
func (s *Service) Stock(ctx context.Context, userID, storeID string, lowOnly bool) ([]StockLine, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return nil, err
	}
	q := `SELECT g.id, g.name, g.unit, g.cost, g.updated_at, COALESCE(st.quantity_milli, 0), COALESCE(st.reorder_milli, 0)
		FROM stores s JOIN restaurant_ingredients g ON g.business_id = s.business_id AND NOT g.archived
		LEFT JOIN restaurant_ingredient_stock st ON st.store_id = s.id AND st.ingredient_id = g.id
		WHERE s.id = $1`
	if lowOnly {
		q += ` AND COALESCE(st.quantity_milli, 0) <= COALESCE(st.reorder_milli, 0)`
	}
	rows, err := s.pool.Query(ctx, q+` ORDER BY lower(g.name)`, storeID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (StockLine, error) {
		var l StockLine
		var q, reorder int64
		g := &l.Ingredient
		err := r.Scan(&g.ID, &g.Name, &g.Unit, &g.Cost, &g.UpdatedAt, &q, &reorder)
		l.Quantity, l.ReorderLevel, l.Low = qty.FromMilli(q), qty.FromMilli(reorder), q <= reorder
		return l, err
	})
}

type Adjustment struct {
	IngredientID string   `json:"ingredientId"`
	Change       *float64 `json:"change"` // + purchase, − waste…
	SetTo        *float64 `json:"setTo"`  // a stock count
	Reason       string   `json:"reason"` // purchase | count | waste | correction
	Note         string   `json:"note"`
	ReorderLevel *float64 `json:"reorderLevel"`
}

var adjustReasons = map[string]bool{"purchase": true, "count": true, "waste": true, "correction": true}

// Adjust changes an ingredient's stock at an outlet (purchases, counts, waste), and/or its reorder level.
func (s *Service) Adjust(ctx context.Context, userID, storeID string, a Adjustment) (StockLine, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return StockLine{}, err
	}
	if !apperr.IsUUID(a.IngredientID) {
		return StockLine{}, apperr.Invalidf("ingredientId", "unknown ingredient")
	}
	var change, setTo, reorder int64
	var ok bool
	switch {
	case a.Change != nil && a.SetTo != nil:
		return StockLine{}, apperr.Invalidf("change", "send change or setTo, not both")
	case a.Change != nil:
		if change, ok = qty.ToMilli(*a.Change); !ok || change == 0 {
			return StockLine{}, apperr.Invalidf("change", "a non-zero number, up to 3 decimals")
		}
		if a.Reason == "waste" && change > 0 {
			change = -change
		}
	case a.SetTo != nil:
		if setTo, ok = qty.ToMilli(*a.SetTo); !ok || setTo < 0 {
			return StockLine{}, apperr.Invalidf("setTo", "0 or more, up to 3 decimals")
		}
	}
	if (a.Change != nil || a.SetTo != nil) && !adjustReasons[a.Reason] {
		return StockLine{}, apperr.Invalidf("reason", "purchase, count, waste or correction")
	}
	if a.ReorderLevel != nil {
		if reorder, ok = qty.ToMilli(*a.ReorderLevel); !ok || reorder < 0 {
			return StockLine{}, apperr.Invalidf("reorderLevel", "0 or more")
		}
	}
	if utf8.RuneCountInString(a.Note) > 300 {
		return StockLine{}, apperr.Invalidf("note", "too long")
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `INSERT INTO restaurant_ingredient_stock (store_id, ingredient_id, business_id)
			SELECT s.id, g.id, s.business_id FROM stores s JOIN restaurant_ingredients g ON g.business_id = s.business_id AND NOT g.archived
			WHERE s.id = $1 AND g.id = $2 ON CONFLICT DO NOTHING`, storeID, a.IngredientID)
		if err != nil {
			return err
		}
		var current int64
		err = tx.QueryRow(ctx, `SELECT quantity_milli FROM restaurant_ingredient_stock WHERE store_id = $1 AND ingredient_id = $2 FOR UPDATE`,
			storeID, a.IngredientID).Scan(&current)
		if errors.Is(err, pgx.ErrNoRows) && tag.RowsAffected() == 0 {
			return apperr.Invalidf("ingredientId", "unknown ingredient")
		}
		if err != nil {
			return err
		}
		if a.SetTo != nil {
			change = setTo - current
		}
		if change != 0 {
			if _, err := tx.Exec(ctx, `UPDATE restaurant_ingredient_stock SET quantity_milli = quantity_milli + $3, updated_at = now()
				WHERE store_id = $1 AND ingredient_id = $2`, storeID, a.IngredientID, change); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_stock_movements (store_id, ingredient_id, change_milli, reason, note, user_id)
				VALUES ($1, $2, $3, $4, $5, $6)`, storeID, a.IngredientID, change, a.Reason, strings.TrimSpace(a.Note), userID); err != nil {
				return err
			}
		}
		if a.ReorderLevel != nil {
			_, err = tx.Exec(ctx, `UPDATE restaurant_ingredient_stock SET reorder_milli = $3 WHERE store_id = $1 AND ingredient_id = $2`,
				storeID, a.IngredientID, reorder)
		}
		return err
	})
	if err != nil {
		return StockLine{}, err
	}
	s.stockChanged(ctx, storeID)
	lines, err := s.Stock(ctx, userID, storeID, false)
	if err != nil {
		return StockLine{}, err
	}
	for _, l := range lines {
		if l.Ingredient.ID == strings.ToLower(a.IngredientID) {
			return l, nil
		}
	}
	return StockLine{}, apperr.ErrNotFound
}

type Movement struct {
	ID     string  `json:"id"`
	Change float64 `json:"change"`
	// kot | kot_cancelled | purchase | count | waste | correction | production | production_use | transfer_out | transfer_in
	Reason    string    `json:"reason"`
	Note      string    `json:"note"`
	KOTID     *string   `json:"kotId"`
	CreatedAt time.Time `json:"createdAt"`
}

// Movements lists the latest 200 stock changes of an ingredient at an outlet.
func (s *Service) Movements(ctx context.Context, userID, storeID, ingredientID string) ([]Movement, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return nil, err
	}
	if !apperr.IsUUID(ingredientID) {
		return nil, apperr.ErrNotFound
	}
	rows, err := s.pool.Query(ctx, `SELECT id, change_milli, reason, note, kot_id, created_at FROM restaurant_stock_movements
		WHERE store_id = $1 AND ingredient_id = $2 ORDER BY created_at DESC LIMIT 200`, storeID, ingredientID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Movement, error) {
		var m Movement
		var c int64
		err := r.Scan(&m.ID, &c, &m.Reason, &m.Note, &m.KOTID, &m.CreatedAt)
		m.Change = qty.FromMilli(c)
		return m, err
	})
}

// lineUseSQL is what each line of a KOT uses: its dish's recipe scaled by its variant, or its combo parts' recipes
// ($1 = the KOT). Columns: ingredient, thousandths.
const lineUseSQL = `SELECT r.ingredient_id, r.quantity_milli::numeric * l.quantity_milli / 1000 * l.recipe_scale_milli / 1000 AS milli
	FROM restaurant_order_lines l JOIN restaurant_recipe_lines r ON r.item_id = l.item_id
	WHERE l.kot_id = $1 AND NOT l.voided
	UNION ALL
	SELECT r.ingredient_id, r.quantity_milli::numeric * l.quantity_milli / 1000 * (p->>'quantity')::numeric
	FROM restaurant_order_lines l CROSS JOIN LATERAL jsonb_array_elements(l.parts) p
	JOIN restaurant_recipe_lines r ON r.item_id = (p->>'itemId')::uuid
	WHERE l.kot_id = $1 AND NOT l.voided`

// consumeKOT deducts (sign −1) or returns (+1) the ingredients a KOT's lines use, per their dishes' recipes.
func consumeKOT(ctx context.Context, tx pgx.Tx, storeID, kotID, userID string, sign int64, reason string) error {
	rows, err := tx.Query(ctx, `SELECT u.ingredient_id, s.business_id, round(sum(u.milli))::bigint
		FROM (`+lineUseSQL+`) u JOIN stores s ON s.id = $2
		GROUP BY u.ingredient_id, s.business_id ORDER BY u.ingredient_id`, kotID, storeID)
	if err != nil {
		return err
	}
	type use struct {
		ingredient, business string
		milli                int64
	}
	uses, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (use, error) {
		var u use
		return u, r.Scan(&u.ingredient, &u.business, &u.milli)
	})
	if err != nil {
		return err
	}
	var user *string
	if userID != "" {
		user = &userID
	}
	for _, u := range uses {
		change := sign * u.milli
		if change == 0 {
			continue
		}
		if _, err := tx.Exec(ctx, `INSERT INTO restaurant_ingredient_stock (store_id, ingredient_id, business_id, quantity_milli)
			VALUES ($1, $2, $3, $4) ON CONFLICT (store_id, ingredient_id) DO UPDATE
			SET quantity_milli = restaurant_ingredient_stock.quantity_milli + EXCLUDED.quantity_milli, updated_at = now()`,
			storeID, u.ingredient, u.business, change); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO restaurant_stock_movements (store_id, ingredient_id, change_milli, reason, kot_id, user_id)
			VALUES ($1, $2, $3, $4, $5, $6)`, storeID, u.ingredient, change, reason, kotID, user); err != nil {
			return err
		}
	}
	return nil
}
