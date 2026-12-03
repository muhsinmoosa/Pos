package restaurant

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

type Category struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Position int    `json:"position"`
	// Channels (dine_in, takeaway, delivery, online) its dishes are sold on, empty = all; dishes may narrow it.
	Channels []string `json:"channels"`
	// Time of day at the outlet ("HH:MM") its dishes are served, both null = all day (breakfast 07:00–11:00).
	AvailableFrom *string `json:"availableFrom"`
	AvailableTo   *string `json:"availableTo"`
}

func (s *Service) Categories(ctx context.Context, userID, businessID string) ([]Category, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, name, position, channels, to_char(available_from, 'HH24:MI'),
		to_char(available_to, 'HH24:MI') FROM restaurant_categories WHERE business_id = $1 ORDER BY position, lower(name)`, businessID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Category, error) {
		var c Category
		return c, r.Scan(&c.ID, &c.Name, &c.Position, &c.Channels, &c.AvailableFrom, &c.AvailableTo)
	})
}

// SaveCategory creates (id "") or renames/reorders a category.
func (s *Service) SaveCategory(ctx context.Context, userID, businessID, id string, in Category) (Category, error) {
	if err := s.biz.RequireBusiness(ctx, userID, CanManageMenu, businessID); err != nil {
		return Category{}, err
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 80 {
		return Category{}, apperr.Invalidf("name", "1–80 characters")
	}
	var err error
	if in.Channels, err = cleanChannels("channels", in.Channels); err != nil {
		return Category{}, err
	}
	if in.AvailableFrom, in.AvailableTo, err = cleanWindow(in.AvailableFrom, in.AvailableTo); err != nil {
		return Category{}, err
	}
	if id == "" {
		err = s.pool.QueryRow(ctx, `INSERT INTO restaurant_categories (business_id, name, position, channels, available_from, available_to)
			VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
			businessID, in.Name, in.Position, in.Channels, in.AvailableFrom, in.AvailableTo).Scan(&in.ID)
	} else {
		if !apperr.IsUUID(id) {
			return Category{}, apperr.ErrNotFound
		}
		in.ID = id
		var tag interface{ RowsAffected() int64 }
		tag, err = s.pool.Exec(ctx, `UPDATE restaurant_categories SET name = $3, position = $4, channels = $5, available_from = $6,
			available_to = $7 WHERE id = $1 AND business_id = $2`, id, businessID, in.Name, in.Position, in.Channels, in.AvailableFrom,
			in.AvailableTo)
		if err == nil && tag.RowsAffected() == 0 {
			return Category{}, apperr.ErrNotFound
		}
	}
	if _, ok := apperr.UniqueViolation(err); ok {
		return Category{}, &apperr.Conflict{Field: "name", Message: "a category with this name exists"}
	}
	if err == nil {
		s.menuChanged(ctx, businessID)
	}
	return in, err
}

func (s *Service) DeleteCategory(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, CanManageMenu, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM restaurant_categories WHERE id = $1 AND business_id = $2`, id, businessID)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	return err
}

// Item is a dish or drink on the menu.
type Item struct {
	ID          string  `json:"id"`
	CategoryID  *string `json:"categoryId"`
	Name        string  `json:"name"`
	ShortCode   string  `json:"shortCode"`
	Description string  `json:"description"`
	Price       int64   `json:"price"`
	TaxRateBps  int     `json:"taxRateBps"` // used when no tax rate is chosen
	TaxRateID   *string `json:"taxRateId"`  // a core tax rate (components, inter-region)
	TaxCode     string  `json:"taxCode"`    // HSN / SAC
	FoodType    string  `json:"foodType"`   // veg | non_veg | egg
	Station     string  `json:"station"`    // kitchen, bar…: KOTs are split by station
	Kind        string  `json:"kind"`       // dish | combo
	// Packaging charge per portion on takeaway and delivery orders.
	PackagingCharge int64         `json:"packagingCharge"`
	Channels        []string      `json:"channels"` // empty = the category's (or every channel)
	AvailableFrom   *string       `json:"availableFrom"`
	AvailableTo     *string       `json:"availableTo"`
	Active          bool          `json:"active"`
	Recipe          []RecipeLine  `json:"recipe"`
	Variants        []Variant     `json:"variants"`
	AddonGroups     []AddonGroup  `json:"addonGroups"`
	ComboParts      []ComboPart   `json:"comboParts"`
	UpdatedAt       time.Time     `json:"updatedAt"`
	Outlet          *OutletStatus `json:"outlet,omitempty"` // in the outlet menu
}

// OutletStatus is a dish at one outlet: its price there and whether it can be ordered now.
type OutletStatus struct {
	Price int64 `json:"price"`
	// PriceOverride is this outlet's own price, or null when it uses the zone or menu price.
	PriceOverride *int64 `json:"priceOverride"`
	// ZonePrice is the price of the outlet's price zone, or null (none, or the dish isn't priced in it).
	ZonePrice *int64 `json:"zonePrice"`
	// The chain policy keeps this caller from changing the price or the on/off switch here (head office isn't bound).
	PriceLocked  bool `json:"priceLocked"`
	SwitchLocked bool `json:"switchLocked"`
	// Switched on by staff (a dish "86'd" for the day is switched off).
	Enabled bool `json:"enabled"`
	// Portions the ingredients on hand allow; null when the dish has no recipe (stock not tracked).
	PortionsLeft *int64 `json:"portionsLeft"`
	// Inside the dish's serving hours now (its own, else its category's).
	InWindow bool `json:"inWindow"`
	// The channels it is sold on here (its own, else its category's; empty = all).
	Channels []string `json:"channels"`
	// Enabled, in its serving hours and (no recipe or at least one portion left).
	Available bool `json:"available"`
}

type RecipeLine struct {
	IngredientID string  `json:"ingredientId"`
	Name         string  `json:"name"`
	Unit         string  `json:"unit"`
	Quantity     float64 `json:"quantity"` // per portion, in the ingredient's unit
}

const itemCols = `i.id, i.category_id, i.name, i.short_code, i.description, i.price, i.tax_rate_bps, i.tax_rate_id, i.tax_code,
	i.food_type, i.station, i.kind, i.packaging_charge, i.channels, to_char(i.available_from, 'HH24:MI'),
	to_char(i.available_to, 'HH24:MI'), i.active, i.updated_at`

func scanItem(row pgx.Row, extra ...any) (Item, error) {
	var it Item
	err := row.Scan(append([]any{&it.ID, &it.CategoryID, &it.Name, &it.ShortCode, &it.Description, &it.Price, &it.TaxRateBps,
		&it.TaxRateID, &it.TaxCode, &it.FoodType, &it.Station, &it.Kind, &it.PackagingCharge, &it.Channels, &it.AvailableFrom,
		&it.AvailableTo, &it.Active, &it.UpdatedAt}, extra...)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return it, apperr.ErrNotFound
	}
	return it, err
}

type ItemInput struct {
	CategoryID  *string      `json:"categoryId"`
	Name        string       `json:"name"`
	ShortCode   string       `json:"shortCode"`
	Description string       `json:"description"`
	Price       int64        `json:"price"`
	TaxRateBps  *int         `json:"taxRateBps"` // default 500, used when no tax rate is chosen
	TaxRateID   string       `json:"taxRateId"`  // "" = none
	TaxCode     string       `json:"taxCode"`
	FoodType    string       `json:"foodType"`
	Station     string       `json:"station"`
	Kind        string       `json:"kind"` // dish (default) | combo
	Active      *bool        `json:"active"`
	Recipe      []RecipeLine `json:"recipe"` // ingredientId + quantity; replaces the recipe when not nil

	PackagingCharge int64        `json:"packagingCharge"`
	Channels        []string     `json:"channels"`
	AvailableFrom   *string      `json:"availableFrom"`
	AvailableTo     *string      `json:"availableTo"`
	Variants        []Variant    `json:"variants"` // replace the dish's variants when not nil (keep ids to keep them)
	AddonGroups     []AddonGroup `json:"addonGroups"`
	ComboParts      []ComboPart  `json:"comboParts"` // combos: the dishes in it
}

var (
	codeRe    = regexp.MustCompile(`^[0-9A-Za-z]{1,10}$`)
	stationRe = regexp.MustCompile(`^[a-z_]{2,20}$`)
	foodTypes = map[string]bool{"veg": true, "non_veg": true, "egg": true}
)

func (in *ItemInput) clean() error {
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 200 {
		return apperr.Invalidf("name", "1–200 characters")
	}
	in.ShortCode = strings.TrimSpace(in.ShortCode)
	if in.ShortCode != "" && !codeRe.MatchString(in.ShortCode) {
		return apperr.Invalidf("shortCode", "up to 10 letters or digits")
	}
	if utf8.RuneCountInString(in.Description) > 500 {
		return apperr.Invalidf("description", "too long")
	}
	if in.Price < 0 {
		return apperr.Invalidf("price", "0 or more")
	}
	if in.TaxRateBps == nil {
		v := 500
		in.TaxRateBps = &v
	}
	if *in.TaxRateBps < 0 || *in.TaxRateBps > 10000 {
		return apperr.Invalidf("taxRateBps", "0–10000 basis points")
	}
	if in.FoodType == "" {
		in.FoodType = "veg"
	}
	if !foodTypes[in.FoodType] {
		return apperr.Invalidf("foodType", "veg, non_veg or egg")
	}
	if in.Station == "" {
		in.Station = "kitchen"
	}
	in.Station = strings.ToLower(strings.TrimSpace(in.Station))
	if !stationRe.MatchString(in.Station) {
		return apperr.Invalidf("station", "a word like kitchen or bar")
	}
	if in.CategoryID != nil && *in.CategoryID == "" {
		in.CategoryID = nil
	}
	if in.CategoryID != nil && !apperr.IsUUID(*in.CategoryID) {
		return apperr.Invalidf("categoryId", "unknown category")
	}
	if in.Active == nil {
		t := true
		in.Active = &t
	}
	if in.TaxCode = strings.TrimSpace(in.TaxCode); utf8.RuneCountInString(in.TaxCode) > 20 {
		return apperr.Invalidf("taxCode", "up to 20 characters")
	}
	if in.PackagingCharge < 0 {
		return apperr.Invalidf("packagingCharge", "0 or more")
	}
	if in.Kind == "" {
		in.Kind = "dish"
	}
	if in.Kind != "dish" && in.Kind != "combo" {
		return apperr.Invalidf("kind", "dish or combo")
	}
	var err error
	if in.Channels, err = cleanChannels("channels", in.Channels); err != nil {
		return err
	}
	if in.AvailableFrom, in.AvailableTo, err = cleanWindow(in.AvailableFrom, in.AvailableTo); err != nil {
		return err
	}
	if err := in.cleanOptions(); err != nil {
		return err
	}
	if len(in.Recipe) > 50 {
		return apperr.Invalidf("recipe", "at most 50 ingredients")
	}
	seen := map[string]bool{}
	for i, r := range in.Recipe {
		if !apperr.IsUUID(r.IngredientID) || seen[strings.ToLower(r.IngredientID)] {
			return apperr.Invalidf("recipe["+strconv.Itoa(i)+"].ingredientId", "unknown ingredient, or listed twice")
		}
		seen[strings.ToLower(r.IngredientID)] = true
		if m, ok := qty.ToMilli(r.Quantity); !ok || m <= 0 {
			return apperr.Invalidf("recipe["+strconv.Itoa(i)+"].quantity", "more than 0, up to 3 decimals")
		}
	}
	return nil
}

func itemErr(err error) error {
	if name, ok := apperr.UniqueViolation(err); ok && name == "restaurant_items_code_key" {
		return &apperr.Conflict{Field: "shortCode", Message: "another item has this code"}
	}
	var fk interface {
		SQLState() string
	}
	if errors.As(err, &fk) && fk.SQLState() == "23503" {
		return apperr.Invalidf("recipe", "unknown category or ingredient")
	}
	return err
}

func (s *Service) countActive(ctx context.Context, tx pgx.Tx, businessID, exclude string) (n int, err error) {
	err = tx.QueryRow(ctx, `SELECT count(*) FROM restaurant_items WHERE business_id = $1 AND active AND id::text <> $2`,
		businessID, exclude).Scan(&n)
	return n, err
}

// SaveItem creates (id "") or updates a menu item and, when given, its recipe. Activating an item counts against
// "restaurant.menu_items".
func (s *Service) SaveItem(ctx context.Context, userID, businessID, id string, in ItemInput) (Item, error) {
	if err := s.biz.RequireBusiness(ctx, userID, CanManageMenu, businessID); err != nil {
		return Item{}, err
	}
	if err := in.clean(); err != nil {
		return Item{}, err
	}
	if err := s.biz.CheckTaxRate(ctx, s.pool, businessID, in.TaxRateID); err != nil {
		return Item{}, err
	}
	var rateID *string
	if in.TaxRateID != "" {
		rateID = &in.TaxRateID
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		wasActive := false
		if id != "" {
			if !apperr.IsUUID(id) {
				return apperr.ErrNotFound
			}
			err := tx.QueryRow(ctx, `SELECT active FROM restaurant_items WHERE id = $1 AND business_id = $2 AND NOT archived FOR UPDATE`,
				id, businessID).Scan(&wasActive)
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.ErrNotFound
			}
			if err != nil {
				return err
			}
		}
		if *in.Active && !wasActive {
			if err := s.biz.CheckLimit(ctx, tx, businessID, LimitMenuItems, func() (int, error) {
				return s.countActive(ctx, tx, businessID, id)
			}); err != nil {
				return err
			}
		}
		var err error
		if id == "" {
			err = tx.QueryRow(ctx, `INSERT INTO restaurant_items (business_id, category_id, name, short_code, description, price,
				tax_rate_bps, food_type, station, active, tax_rate_id, tax_code, kind, packaging_charge, channels, available_from,
				available_to) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
				businessID, in.CategoryID, in.Name, in.ShortCode, in.Description, in.Price, *in.TaxRateBps, in.FoodType,
				in.Station, *in.Active, rateID, in.TaxCode, in.Kind, in.PackagingCharge, in.Channels, in.AvailableFrom,
				in.AvailableTo).Scan(&id)
		} else {
			_, err = tx.Exec(ctx, `UPDATE restaurant_items SET category_id = $3, name = $4, short_code = $5, description = $6,
				price = $7, tax_rate_bps = $8, food_type = $9, station = $10, active = $11, tax_rate_id = $12, tax_code = $13,
				kind = $14, packaging_charge = $15, channels = $16, available_from = $17, available_to = $18, updated_at = now()
				WHERE id = $1 AND business_id = $2`, id, businessID, in.CategoryID, in.Name, in.ShortCode, in.Description,
				in.Price, *in.TaxRateBps, in.FoodType, in.Station, *in.Active, rateID, in.TaxCode, in.Kind, in.PackagingCharge,
				in.Channels, in.AvailableFrom, in.AvailableTo)
		}
		if err != nil {
			return err
		}
		if err := saveOptions(ctx, tx, businessID, id, &in); err != nil {
			return err
		}
		if in.Recipe == nil {
			return nil
		}
		if _, err := tx.Exec(ctx, `DELETE FROM restaurant_recipe_lines WHERE item_id = $1`, id); err != nil {
			return err
		}
		for _, r := range in.Recipe {
			m, _ := qty.ToMilli(r.Quantity)
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_recipe_lines (item_id, ingredient_id, business_id, quantity_milli)
				SELECT $1, g.id, $2, $4 FROM restaurant_ingredients g WHERE g.id = $3 AND g.business_id = $2 AND NOT g.archived`,
				id, businessID, r.IngredientID, m); err != nil {
				return err
			}
		}
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM restaurant_recipe_lines WHERE item_id = $1`, id).Scan(&n); err != nil {
			return err
		}
		if n != len(in.Recipe) {
			return apperr.Invalidf("recipe", "unknown ingredient")
		}
		return nil
	})
	if err != nil {
		return Item{}, itemErr(err)
	}
	s.menuChanged(ctx, businessID)
	return s.item(ctx, businessID, id)
}

// ArchiveItem removes an item from the menu for good (kept for past orders).
func (s *Service) ArchiveItem(ctx context.Context, userID, businessID, id string) error {
	if err := s.biz.RequireBusiness(ctx, userID, CanManageMenu, businessID); err != nil {
		return err
	}
	if !apperr.IsUUID(id) {
		return apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `UPDATE restaurant_items SET archived = true, active = false, updated_at = now()
		WHERE id = $1 AND business_id = $2 AND NOT archived`, id, businessID)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	if err == nil {
		s.menuChanged(ctx, businessID)
	}
	return err
}

func (s *Service) item(ctx context.Context, businessID, id string) (Item, error) {
	it, err := scanItem(s.pool.QueryRow(ctx, `SELECT `+itemCols+` FROM restaurant_items i WHERE i.id = $1 AND i.business_id = $2`, id, businessID))
	if err != nil {
		return it, err
	}
	list := []Item{it}
	err = s.loadRecipes(ctx, list)
	return list[0], err
}

// loadRecipes fills recipes, variants, add-ons and combo parts.

func (s *Service) loadRecipes(ctx context.Context, list []Item) error {
	if len(list) == 0 {
		return nil
	}
	if err := s.loadOptions(ctx, s.pool, list, ""); err != nil {
		return err
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID], ids[i] = i, list[i].ID
		list[i].Recipe = []RecipeLine{}
	}
	rows, err := s.pool.Query(ctx, `SELECT r.item_id, g.id, g.name, g.unit, r.quantity_milli FROM restaurant_recipe_lines r
		JOIN restaurant_ingredients g ON g.id = r.ingredient_id WHERE r.item_id = ANY($1::uuid[]) ORDER BY g.name`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var itemID string
		var r RecipeLine
		var m int64
		if err := rows.Scan(&itemID, &r.IngredientID, &r.Name, &r.Unit, &m); err != nil {
			return err
		}
		r.Quantity = qty.FromMilli(m)
		list[idx[itemID]].Recipe = append(list[idx[itemID]].Recipe, r)
	}
	return rows.Err()
}

// Items lists the business's menu (archived items left out).
func (s *Service) Items(ctx context.Context, userID, businessID string, activeOnly bool) ([]Item, error) {
	if _, err := s.biz.Get(ctx, userID, businessID); err != nil {
		return nil, err
	}
	q := `SELECT ` + itemCols + ` FROM restaurant_items i LEFT JOIN restaurant_categories c ON c.id = i.category_id
		WHERE i.business_id = $1 AND NOT i.archived`
	if activeOnly {
		q += ` AND i.active`
	}
	rows, err := s.pool.Query(ctx, q+` ORDER BY c.position NULLS LAST, lower(c.name), lower(i.name)`, businessID)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Item, error) { return scanItem(r) })
	if err != nil {
		return nil, err
	}
	return out, s.loadRecipes(ctx, out)
}

// outletMenuSQL: active dishes with the outlet's price (its override, else its zone's, else the menu's), staff
// switch, portions left and their category's channels and hours ($1 business, $2 store).
const outletMenuSQL = `SELECT ` + itemCols + `, COALESCE(o.price_override, zp.price, i.price), o.price_override, zp.price,
	COALESCE(o.available, true),
	(SELECT min(GREATEST(COALESCE(st.quantity_milli, 0), 0) / r.quantity_milli) FROM restaurant_recipe_lines r
		LEFT JOIN restaurant_ingredient_stock st ON st.store_id = $2 AND st.ingredient_id = r.ingredient_id
		WHERE r.item_id = i.id),
	COALESCE(c.channels, '{}'), to_char(c.available_from, 'HH24:MI'), to_char(c.available_to, 'HH24:MI')
	FROM restaurant_items i
	LEFT JOIN restaurant_item_outlet o ON o.store_id = $2 AND o.item_id = i.id
	LEFT JOIN restaurant_outlet_zones oz ON oz.store_id = $2
	LEFT JOIN restaurant_zone_prices zp ON zp.zone_id = oz.zone_id AND zp.item_id = i.id
	LEFT JOIN restaurant_categories c ON c.id = i.category_id
	WHERE i.business_id = $1 AND i.active`

// scanOutletItem reads a row of outletMenuSQL; now is the outlet's local time of day ("15:04").
func scanOutletItem(row pgx.Row, now string) (Item, error) {
	var st OutletStatus
	var catChannels []string
	var catFrom, catTo *string
	it, err := scanItem(row, &st.Price, &st.PriceOverride, &st.ZonePrice, &st.Enabled, &st.PortionsLeft, &catChannels, &catFrom, &catTo)
	st.Channels = it.Channels
	if len(st.Channels) == 0 {
		st.Channels = catChannels
	}
	from, to := it.AvailableFrom, it.AvailableTo
	if from == nil {
		from, to = catFrom, catTo
	}
	st.InWindow = inWindow(now, from, to)
	st.Available = st.Enabled && st.InWindow && (st.PortionsLeft == nil || *st.PortionsLeft > 0)
	it.Outlet = &st
	return it, err
}

// OutletMenu is what waiters and the till see: active dishes with this outlet's price and availability.
func (s *Service) OutletMenu(ctx context.Context, userID, storeID string) ([]Item, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return nil, err
	}
	items, err := s.outletMenu(ctx, s.pool, storeID, nil)
	if err != nil {
		return nil, err
	}
	return items, s.markLocks(ctx, userID, storeID, items)
}

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// localNow is the outlet's current time.
func (s *Service) localNow(ctx context.Context, q querier, storeID string) (time.Time, error) {
	var tzName string
	if err := q.QueryRow(ctx, `SELECT timezone FROM stores WHERE id = $1`, storeID).Scan(&tzName); err != nil {
		return time.Time{}, err
	}
	tz, err := time.LoadLocation(tzName)
	if err != nil {
		tz = time.UTC
	}
	return s.now().In(tz), nil
}

// outletMenu lists the outlet's menu with variants, add-ons and combo parts (only the given item IDs when ids is
// not nil). Combos are available when their parts are, and as many as their parts allow.
func (s *Service) outletMenu(ctx context.Context, q querier, storeID string, ids []string) ([]Item, error) {
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return nil, err
	}
	now, err := s.localNow(ctx, q, storeID)
	if err != nil {
		return nil, err
	}
	hhmm := now.Format("15:04")
	rows, err := q.Query(ctx, outletMenuSQL+` ORDER BY c.position NULLS LAST, lower(c.name), lower(i.name)`, businessID, storeID)
	if err != nil {
		return nil, err
	}
	all, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Item, error) { return scanOutletItem(r, hhmm) })
	if err != nil {
		return nil, err
	}
	if err := s.loadOptions(ctx, q, all, storeID); err != nil {
		return nil, err
	}
	byID := map[string]*Item{}
	for i := range all {
		byID[all[i].ID] = &all[i]
	}
	for i := range all {
		it := &all[i]
		if it.Kind != "combo" || len(it.ComboParts) == 0 {
			continue
		}
		for _, p := range it.ComboParts {
			part, ok := byID[p.ItemID]
			if !ok || !part.Outlet.Enabled {
				it.Outlet.Available = false
				continue
			}
			if part.Outlet.PortionsLeft != nil {
				m, _ := qty.ToMilli(p.Quantity)
				n := *part.Outlet.PortionsLeft * 1000 / max(m, 1)
				if it.Outlet.PortionsLeft == nil || n < *it.Outlet.PortionsLeft {
					it.Outlet.PortionsLeft = &n
				}
			}
		}
		if it.Outlet.PortionsLeft != nil && *it.Outlet.PortionsLeft <= 0 {
			it.Outlet.Available = false
		}
	}
	if ids == nil {
		return all, nil
	}
	want := map[string]bool{}
	for _, id := range ids {
		want[id] = true
	}
	out := []Item{}
	for _, it := range all {
		if want[it.ID] {
			out = append(out, it)
		}
	}
	return out, nil
}

// OutletInput sets both fields: send the current priceOverride (from OutletStatus) to keep it.
type OutletInput struct {
	Enabled       bool   `json:"enabled"`
	PriceOverride *int64 `json:"priceOverride"` // null = the menu price
}

// SetOutletItem switches a dish on or off at an outlet, or sets its price there, as the chain policy allows.
func (s *Service) SetOutletItem(ctx context.Context, userID, storeID, itemID string, in OutletInput) (Item, error) {
	if err := s.biz.RequireStore(ctx, userID, CanRunOutlet, storeID); err != nil {
		return Item{}, err
	}
	if !apperr.IsUUID(itemID) {
		return Item{}, apperr.ErrNotFound
	}
	if in.PriceOverride != nil && *in.PriceOverride < 0 {
		return Item{}, apperr.Invalidf("priceOverride", "0 or more")
	}
	if err := s.checkOutletChange(ctx, userID, storeID, itemID, in); err != nil {
		return Item{}, err
	}
	tag, err := s.pool.Exec(ctx, `INSERT INTO restaurant_item_outlet (store_id, item_id, business_id, available, price_override)
		SELECT st.id, i.id, st.business_id, $3, $4 FROM stores st JOIN restaurant_items i ON i.business_id = st.business_id
		WHERE st.id = $1 AND i.id = $2 AND NOT i.archived
		ON CONFLICT (store_id, item_id) DO UPDATE SET available = EXCLUDED.available, price_override = EXCLUDED.price_override,
			updated_at = now()`, storeID, itemID, in.Enabled, in.PriceOverride)
	if err != nil {
		return Item{}, err
	}
	if tag.RowsAffected() == 0 {
		return Item{}, apperr.ErrNotFound
	}
	s.stockChanged(ctx, storeID)
	list, err := s.outletMenu(ctx, s.pool, storeID, []string{itemID})
	if err != nil {
		return Item{}, err
	}
	if len(list) == 0 {
		return Item{}, apperr.Invalidf("itemId", "this item is not active on the menu")
	}
	return list[0], s.markLocks(ctx, userID, storeID, list)
}

// menuChanged: the menu changed for a business; online channels re-send it.
func (s *Service) menuChanged(ctx context.Context, businessID string) {
	if s.online != nil {
		s.online.MenuChanged(ctx, businessID)
	}
}

// stockChanged: availability may have changed at an outlet; online channels get the difference.
func (s *Service) stockChanged(ctx context.Context, storeID string) {
	if s.online != nil {
		s.online.StockChanged(ctx, storeID)
	}
}
