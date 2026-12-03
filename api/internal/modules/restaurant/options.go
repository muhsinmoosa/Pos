package restaurant

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Menu options: variants (half/full, sizes), add-on groups (extra cheese), combos, and when and where a dish is sold.

// Variant is a way a dish is sold, at its own price. RecipeScale scales the dish's recipe (0.5 = a half portion).
type Variant struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Price       int64   `json:"price"`
	RecipeScale float64 `json:"recipeScale"`
}

// AddonGroup is a choice on a dish: at least MinSelect and at most MaxSelect of its add-ons.
type AddonGroup struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	MinSelect int     `json:"minSelect"`
	MaxSelect int     `json:"maxSelect"`
	Addons    []Addon `json:"addons"`
}

type Addon struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Price int64  `json:"price"`
}

// ComboPart is a dish in a combo; the KOT shows the parts and their recipes use stock.
type ComboPart struct {
	ItemID   string  `json:"itemId"`
	Name     string  `json:"name"`
	Quantity float64 `json:"quantity"`
}

// Channels a dish can be sold on.
var channelNames = map[string]bool{"dine_in": true, "takeaway": true, "delivery": true, "online": true}

func cleanChannels(field string, in []string) ([]string, error) {
	out := []string{}
	for _, c := range in {
		c = strings.ToLower(strings.TrimSpace(c))
		if !channelNames[c] {
			return nil, apperr.Invalidf(field, "dine_in, takeaway, delivery or online")
		}
		if !slices.Contains(out, c) {
			out = append(out, c)
		}
	}
	if len(out) == len(channelNames) {
		return []string{}, nil // every channel
	}
	return out, nil
}

var hhmmRe = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

// cleanWindow checks serving hours: both set ("HH:MM"; to before from wraps past midnight) or neither.
func cleanWindow(from, to *string) (*string, *string, error) {
	if from != nil && *from == "" {
		from = nil
	}
	if to != nil && *to == "" {
		to = nil
	}
	if (from == nil) != (to == nil) {
		return nil, nil, apperr.Invalidf("availableTo", "give both start and end times, or neither")
	}
	if from == nil {
		return nil, nil, nil
	}
	if !hhmmRe.MatchString(*from) || !hhmmRe.MatchString(*to) || *from == *to {
		return nil, nil, apperr.Invalidf("availableFrom", "times like 07:00 and 11:30, not equal")
	}
	return from, to, nil
}

// inWindow says whether now ("15:04") is inside [from, to), wrapping past midnight when to < from.
func inWindow(now string, from, to *string) bool {
	if from == nil || to == nil {
		return true
	}
	if *from < *to {
		return now >= *from && now < *to
	}
	return now >= *from || now < *to
}

// sellsOn says whether a dish at an outlet is sold on a channel (order type).
func sellsOn(st *OutletStatus, channel string) bool {
	return len(st.Channels) == 0 || slices.Contains(st.Channels, channel)
}

func (in *ItemInput) cleanOptions() error {
	if len(in.Variants) > 20 {
		return apperr.Invalidf("variants", "at most 20")
	}
	names := map[string]bool{}
	for i := range in.Variants {
		v := &in.Variants[i]
		f := fmt.Sprintf("variants[%d]", i)
		v.Name = strings.TrimSpace(v.Name)
		if v.Name == "" || utf8.RuneCountInString(v.Name) > 60 || names[strings.ToLower(v.Name)] {
			return apperr.Invalidf(f+".name", "1–60 characters, each different")
		}
		names[strings.ToLower(v.Name)] = true
		if v.Price < 0 {
			return apperr.Invalidf(f+".price", "0 or more")
		}
		if v.RecipeScale == 0 {
			v.RecipeScale = 1
		}
		if m, ok := qty.ToMilli(v.RecipeScale); !ok || m <= 0 || m > 100000 {
			return apperr.Invalidf(f+".recipeScale", "more than 0 (0.5 = half the recipe)")
		}
		if v.ID != "" && !apperr.IsUUID(v.ID) {
			return apperr.Invalidf(f+".id", "unknown variant")
		}
	}
	if len(in.AddonGroups) > 10 {
		return apperr.Invalidf("addonGroups", "at most 10")
	}
	for i := range in.AddonGroups {
		g := &in.AddonGroups[i]
		f := fmt.Sprintf("addonGroups[%d]", i)
		g.Name = strings.TrimSpace(g.Name)
		if g.Name == "" || utf8.RuneCountInString(g.Name) > 60 {
			return apperr.Invalidf(f+".name", "1–60 characters")
		}
		if g.ID != "" && !apperr.IsUUID(g.ID) {
			return apperr.Invalidf(f+".id", "unknown group")
		}
		if len(g.Addons) == 0 || len(g.Addons) > 30 {
			return apperr.Invalidf(f+".addons", "1–30 add-ons")
		}
		if g.MaxSelect == 0 {
			g.MaxSelect = 1
		}
		if g.MinSelect < 0 || g.MaxSelect < g.MinSelect || g.MaxSelect > len(g.Addons) {
			return apperr.Invalidf(f+".maxSelect", "0 ≤ min ≤ max ≤ the number of add-ons")
		}
		for j := range g.Addons {
			a := &g.Addons[j]
			a.Name = strings.TrimSpace(a.Name)
			if a.Name == "" || utf8.RuneCountInString(a.Name) > 60 || a.Price < 0 || (a.ID != "" && !apperr.IsUUID(a.ID)) {
				return apperr.Invalidf(fmt.Sprintf("%s.addons[%d]", f, j), "a name (1–60 characters) and a price of 0 or more")
			}
		}
	}
	if in.Kind == "combo" {
		if in.ComboParts != nil && (len(in.ComboParts) < 2 || len(in.ComboParts) > 20) {
			return apperr.Invalidf("comboParts", "2–20 dishes")
		}
		if len(in.Variants) > 0 {
			return apperr.Invalidf("variants", "combos have one price")
		}
	} else if len(in.ComboParts) > 0 {
		return apperr.Invalidf("comboParts", "only combos have parts")
	}
	seen := map[string]bool{}
	for i, p := range in.ComboParts {
		f := fmt.Sprintf("comboParts[%d]", i)
		if !apperr.IsUUID(p.ItemID) || seen[strings.ToLower(p.ItemID)] {
			return apperr.Invalidf(f+".itemId", "unknown dish, or listed twice")
		}
		seen[strings.ToLower(p.ItemID)] = true
		if m, ok := qty.ToMilli(p.Quantity); !ok || m <= 0 {
			return apperr.Invalidf(f+".quantity", "more than 0")
		}
	}
	return nil
}

// saveOptions replaces a dish's variants, add-on groups and combo parts with the input's (each when not nil).
// Rows keep their IDs when the input sends them back.
func saveOptions(ctx context.Context, tx pgx.Tx, businessID, itemID string, in *ItemInput) error {
	if in.Variants != nil {
		keep := []string{}
		for i, v := range in.Variants {
			scale, _ := qty.ToMilli(v.RecipeScale)
			id := strings.ToLower(v.ID)
			if id != "" {
				tag, err := tx.Exec(ctx, `UPDATE restaurant_item_variants SET name = $3, price = $4, recipe_scale_milli = $5, position = $6
					WHERE id = $1 AND item_id = $2`, id, itemID, v.Name, v.Price, scale, i)
				if err != nil {
					return err
				}
				if tag.RowsAffected() == 0 {
					id = ""
				}
			}
			if id == "" {
				if err := tx.QueryRow(ctx, `INSERT INTO restaurant_item_variants (item_id, business_id, name, price, recipe_scale_milli, position)
					VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, itemID, businessID, v.Name, v.Price, scale, i).Scan(&id); err != nil {
					return err
				}
			}
			keep = append(keep, id)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM restaurant_item_variants WHERE item_id = $1 AND NOT (id = ANY($2::uuid[]))`, itemID, keep); err != nil {
			return err
		}
	}
	if in.AddonGroups != nil {
		keep := []string{}
		for i, g := range in.AddonGroups {
			id := strings.ToLower(g.ID)
			if id != "" {
				tag, err := tx.Exec(ctx, `UPDATE restaurant_addon_groups SET name = $3, min_select = $4, max_select = $5, position = $6
					WHERE id = $1 AND item_id = $2`, id, itemID, g.Name, g.MinSelect, g.MaxSelect, i)
				if err != nil {
					return err
				}
				if tag.RowsAffected() == 0 {
					id = ""
				}
			}
			if id == "" {
				if err := tx.QueryRow(ctx, `INSERT INTO restaurant_addon_groups (item_id, business_id, name, min_select, max_select, position)
					VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, itemID, businessID, g.Name, g.MinSelect, g.MaxSelect, i).Scan(&id); err != nil {
					return err
				}
			}
			keep = append(keep, id)
			keepAddons := []string{}
			for j, a := range g.Addons {
				aid := strings.ToLower(a.ID)
				if aid != "" {
					tag, err := tx.Exec(ctx, `UPDATE restaurant_addons SET name = $3, price = $4, position = $5 WHERE id = $1 AND group_id = $2`,
						aid, id, a.Name, a.Price, j)
					if err != nil {
						return err
					}
					if tag.RowsAffected() == 0 {
						aid = ""
					}
				}
				if aid == "" {
					if err := tx.QueryRow(ctx, `INSERT INTO restaurant_addons (group_id, name, price, position) VALUES ($1, $2, $3, $4) RETURNING id`,
						id, a.Name, a.Price, j).Scan(&aid); err != nil {
						return err
					}
				}
				keepAddons = append(keepAddons, aid)
			}
			if _, err := tx.Exec(ctx, `DELETE FROM restaurant_addons WHERE group_id = $1 AND NOT (id = ANY($2::uuid[]))`, id, keepAddons); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM restaurant_addon_groups WHERE item_id = $1 AND NOT (id = ANY($2::uuid[]))`, itemID, keep); err != nil {
			return err
		}
	}
	if in.Kind != "combo" {
		_, err := tx.Exec(ctx, `DELETE FROM restaurant_combo_parts WHERE combo_id = $1`, itemID)
		return err
	}
	if in.ComboParts == nil {
		return nil
	}
	if _, err := tx.Exec(ctx, `DELETE FROM restaurant_combo_parts WHERE combo_id = $1`, itemID); err != nil {
		return err
	}
	for i, p := range in.ComboParts {
		m, _ := qty.ToMilli(p.Quantity)
		tag, err := tx.Exec(ctx, `INSERT INTO restaurant_combo_parts (combo_id, item_id, business_id, quantity_milli, position)
			SELECT $1, i.id, $2, $4, $5 FROM restaurant_items i WHERE i.id = $3 AND i.business_id = $2 AND i.kind = 'dish'
			AND NOT i.archived AND i.id <> $1`, itemID, businessID, strings.ToLower(p.ItemID), m, i)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return apperr.Invalidf(fmt.Sprintf("comboParts[%d].itemId", i), "not a dish on the menu")
		}
	}
	return nil
}

// loadOptions fills variants, add-on groups and combo parts. With a store, variants carry that outlet's price (its
// price zone's, else the menu's).
func (s *Service) loadOptions(ctx context.Context, q querier, list []Item, storeID string) error {
	if len(list) == 0 {
		return nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID], ids[i] = i, list[i].ID
		list[i].Variants, list[i].AddonGroups, list[i].ComboParts = []Variant{}, []AddonGroup{}, []ComboPart{}
		if list[i].Channels == nil {
			list[i].Channels = []string{}
		}
	}
	rows, err := q.Query(ctx, `SELECT v.item_id, v.id, v.name, COALESCE(zv.price, v.price), v.recipe_scale_milli
		FROM restaurant_item_variants v
		LEFT JOIN restaurant_outlet_zones oz ON oz.store_id = NULLIF($2, '')::uuid
		LEFT JOIN restaurant_zone_variant_prices zv ON zv.zone_id = oz.zone_id AND zv.variant_id = v.id
		WHERE v.item_id = ANY($1::uuid[]) ORDER BY v.item_id, v.position`, ids, storeID)
	if err != nil {
		return err
	}
	for rows.Next() {
		var itemID string
		var v Variant
		var m int64
		if err := rows.Scan(&itemID, &v.ID, &v.Name, &v.Price, &m); err != nil {
			rows.Close()
			return err
		}
		v.RecipeScale = qty.FromMilli(m)
		list[idx[itemID]].Variants = append(list[idx[itemID]].Variants, v)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = q.Query(ctx, `SELECT g.item_id, g.id, g.name, g.min_select, g.max_select, a.id, a.name, a.price
		FROM restaurant_addon_groups g JOIN restaurant_addons a ON a.group_id = g.id
		WHERE g.item_id = ANY($1::uuid[]) ORDER BY g.item_id, g.position, a.position`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var itemID string
		var g AddonGroup
		var a Addon
		if err := rows.Scan(&itemID, &g.ID, &g.Name, &g.MinSelect, &g.MaxSelect, &a.ID, &a.Name, &a.Price); err != nil {
			rows.Close()
			return err
		}
		it := &list[idx[itemID]]
		if n := len(it.AddonGroups); n == 0 || it.AddonGroups[n-1].ID != g.ID {
			g.Addons = []Addon{}
			it.AddonGroups = append(it.AddonGroups, g)
		}
		last := &it.AddonGroups[len(it.AddonGroups)-1]
		last.Addons = append(last.Addons, a)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = q.Query(ctx, `SELECT p.combo_id, p.item_id, i.name, p.quantity_milli FROM restaurant_combo_parts p
		JOIN restaurant_items i ON i.id = p.item_id WHERE p.combo_id = ANY($1::uuid[]) ORDER BY p.combo_id, p.position`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var comboID string
		var p ComboPart
		var m int64
		if err := rows.Scan(&comboID, &p.ItemID, &p.Name, &m); err != nil {
			return err
		}
		p.Quantity = qty.FromMilli(m)
		list[idx[comboID]].ComboParts = append(list[idx[comboID]].ComboParts, p)
	}
	return rows.Err()
}

// Modifier is an add-on chosen on an order line (a snapshot of its name and price).
type Modifier struct {
	ID    string `json:"id"`
	Group string `json:"group"`
	Name  string `json:"name"`
	Price int64  `json:"price"`
}

// LinePart is a dish in a combo line, as the KOT shows it.
type LinePart struct {
	ItemID   string  `json:"itemId"`
	Name     string  `json:"name"`
	Quantity float64 `json:"quantity"` // per combo
}

// choose works out what a line of a dish costs with its variant and add-ons, checking the choice is allowed.
// Returns the unit price, the name (with the variant), the recipe scale and the chosen add-ons.
func choose(it Item, f, variantID string, addonIDs []string) (int64, string, int64, []Modifier, error) {
	price, name, scale := it.Outlet.Price, it.Name, int64(1000)
	if len(it.Variants) > 0 {
		if variantID == "" {
			return 0, "", 0, nil, apperr.Invalidf(f+".variantId", "choose "+variantNames(it.Variants))
		}
		found := false
		for _, v := range it.Variants {
			if strings.EqualFold(v.ID, variantID) {
				found = true
				price, name = v.Price, it.Name+" ("+v.Name+")"
				scale, _ = qty.ToMilli(v.RecipeScale)
			}
		}
		if !found {
			return 0, "", 0, nil, apperr.Invalidf(f+".variantId", "not a choice for "+it.Name)
		}
	} else if variantID != "" {
		return 0, "", 0, nil, apperr.Invalidf(f+".variantId", it.Name+" has no variants")
	}
	mods := []Modifier{}
	picked := map[string]bool{}
	for _, id := range addonIDs {
		if picked[strings.ToLower(id)] {
			return 0, "", 0, nil, apperr.Invalidf(f+".addons", "an add-on is chosen twice")
		}
		picked[strings.ToLower(id)] = true
	}
	used := 0
	for _, g := range it.AddonGroups {
		n := 0
		for _, a := range g.Addons {
			if picked[a.ID] {
				n++
				used++
				price += a.Price
				mods = append(mods, Modifier{ID: a.ID, Group: g.Name, Name: a.Name, Price: a.Price})
			}
		}
		if n < g.MinSelect || n > g.MaxSelect {
			msg := fmt.Sprintf("%s: choose %d–%d", g.Name, g.MinSelect, g.MaxSelect)
			if g.MinSelect == g.MaxSelect {
				msg = fmt.Sprintf("%s: choose %d", g.Name, g.MinSelect)
			}
			return 0, "", 0, nil, apperr.Invalidf(f+".addons", msg)
		}
	}
	if used != len(picked) {
		return 0, "", 0, nil, apperr.Invalidf(f+".addons", "not an add-on of "+it.Name)
	}
	return price, name, scale, mods, nil
}

func variantNames(vs []Variant) string {
	names := make([]string, len(vs))
	for i, v := range vs {
		names[i] = v.Name
	}
	return strings.Join(names, " or ")
}
