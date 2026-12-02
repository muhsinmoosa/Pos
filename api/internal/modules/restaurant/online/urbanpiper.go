package online

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"time"
)

// UrbanPiper talks to UrbanPiper's POS integration API, which relays to Swiggy, Zomato and other platforms.
//
// Field names follow UrbanPiper's published POS integration API (catalogue ingestion, item and store actions,
// order status, order relay, order status and rider webhooks). Check them against the UrbanPiper sandbox
// (pos-int.urbanpiper.com) before going live. The tests in urbanpiper_test.go pin the shapes used here.
//
// Credentials: "username" and "apiKey" (Atlas → Settings → API access). The connection's location reference is the
// store's ref ID in UrbanPiper.
type UrbanPiper struct {
	BaseURL string // e.g. https://pos-int.urbanpiper.com (sandbox) or https://api.urbanpiper.com
	HTTP    *http.Client
}

func NewUrbanPiper(baseURL string) *UrbanPiper {
	return &UrbanPiper{BaseURL: strings.TrimRight(baseURL, "/"), HTTP: &http.Client{Timeout: 20 * time.Second}}
}

func (u *UrbanPiper) CredentialFields() []string { return []string{"username", "apiKey"} }
func (u *UrbanPiper) NeedsLocationRef() bool     { return true }

func (u *UrbanPiper) call(ctx context.Context, c Conn, method, path string, body any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, u.BaseURL+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "apikey "+c.Credentials["username"]+":"+c.Credentials["apiKey"])
	res, err := u.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("urbanpiper %s %s: %w", method, path, err)
	}
	defer res.Body.Close()
	msg, _ := io.ReadAll(io.LimitReader(res.Body, 2048))
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return nil
	}
	text := fmt.Sprintf("urbanpiper %s %s: HTTP %d: %s", method, path, res.StatusCode, strings.TrimSpace(string(msg)))
	if res.StatusCode >= 400 && res.StatusCode < 500 && res.StatusCode != http.StatusRequestTimeout && res.StatusCode != http.StatusTooManyRequests {
		return Permanent(text)
	}
	return fmt.Errorf("%s", text)
}

// rupees converts minor units to the decimal amounts UrbanPiper uses.
func rupees(minor int64) float64 { return float64(minor) / 100 }

func minor(v float64) int64 { return int64(math.Round(v * 100)) }

type upCategory struct {
	RefID     string `json:"ref_id"`
	Name      string `json:"name"`
	SortOrder int    `json:"sort_order"`
	Active    bool   `json:"active"`
}

type upItem struct {
	RefID            string   `json:"ref_id"`
	Title            string   `json:"title"`
	Available        bool     `json:"available"`
	SoldAtStore      bool     `json:"sold_at_store"`
	Price            float64  `json:"price"`
	CurrentStock     int      `json:"current_stock"` // -1: not tracked by UrbanPiper (we send availability instead)
	CategoryRefIDs   []string `json:"category_ref_ids"`
	FulfillmentModes []string `json:"fulfillment_modes"`
	FoodType         string   `json:"food_type,omitempty"` // "1" veg, "2" non-veg, "3" egg (verify against the sandbox)
}

var upFoodTypes = map[string]string{"veg": "1", "non_veg": "2", "egg": "3"}

type upTax struct {
	Code       string         `json:"code"`
	Title      string         `json:"title"`
	Active     bool           `json:"active"`
	Structure  upTaxStructure `json:"structure"`
	ItemRefIDs []string       `json:"item_ref_ids"`
	ClearItems bool           `json:"clear_items"`
}

type upTaxStructure struct {
	Type         string  `json:"type"`
	ApplicableOn string  `json:"applicable_on"`
	Value        float64 `json:"value"`
}

type upOptionGroup struct {
	RefID         string   `json:"ref_id"`
	Title         string   `json:"title"`
	MinSelectable int      `json:"min_selectable"`
	MaxSelectable int      `json:"max_selectable"`
	Active        bool     `json:"active"`
	ItemRefIDs    []string `json:"item_ref_ids"`
}

type upCatOption struct {
	RefID          string   `json:"ref_id"`
	Title          string   `json:"title"`
	Available      bool     `json:"available"`
	SoldAtStore    bool     `json:"sold_at_store"`
	Price          float64  `json:"price"`
	OptGroupRefIDs []string `json:"opt_grp_ref_ids"`
}

type upCharge struct {
	Code             string         `json:"code"`
	Title            string         `json:"title"`
	Active           bool           `json:"active"`
	Structure        upTaxStructure `json:"structure"`
	FulfillmentModes []string       `json:"fulfillment_modes"`
	ItemRefIDs       []string       `json:"item_ref_ids"`
	ClearItems       bool           `json:"clear_items"`
}

type upCatalogue struct {
	Categories   []upCategory    `json:"categories"`
	Items        []upItem        `json:"items"`
	OptionGroups []upOptionGroup `json:"option_groups"`
	Options      []upCatOption   `json:"options"`
	Taxes        []upTax         `json:"taxes"`
	Charges      []upCharge      `json:"charges"`
}

// buildCatalogue makes UrbanPiper's catalogue. Platforms show prices before tax, so tax-inclusive prices are
// converted, and each tax rate becomes CGST and SGST at half the rate (Indian GST, UrbanPiper's market).
// Variants become a required one-of option group priced above the cheapest variant (the item's price); add-on
// groups become option groups; packaging becomes a per-quantity charge. (Verify the option fields against the
// UrbanPiper sandbox.)
func buildCatalogue(m Menu) upCatalogue {
	cat := upCatalogue{Categories: []upCategory{}, Items: []upItem{}, OptionGroups: []upOptionGroup{}, Options: []upCatOption{},
		Taxes: []upTax{}, Charges: []upCharge{}}
	seen := map[string]bool{}
	byRate := map[int][]string{}
	byPack := map[int64][]string{}
	preTax := func(price int64, bps int) int64 {
		if m.PricesIncludeTax && bps > 0 {
			return int64(math.Round(float64(price) * 10000 / float64(10000+bps)))
		}
		return price
	}
	addGroup := func(it MenuItem, g MenuOptionGroup, base int64) {
		cat.OptionGroups = append(cat.OptionGroups, upOptionGroup{RefID: g.Ref, Title: g.Name, MinSelectable: g.Min, MaxSelectable: g.Max,
			Active: true, ItemRefIDs: []string{it.Ref}})
		for _, o := range g.Options {
			cat.Options = append(cat.Options, upCatOption{RefID: o.Ref, Title: o.Name, Available: it.InStock, SoldAtStore: true,
				Price: rupees(preTax(o.Price-base, it.TaxRateBps)), OptGroupRefIDs: []string{g.Ref}})
		}
	}
	for _, it := range m.Items {
		if !seen[it.CategoryRef] {
			seen[it.CategoryRef] = true
			cat.Categories = append(cat.Categories, upCategory{RefID: it.CategoryRef, Name: it.Category, SortOrder: len(cat.Categories), Active: true})
		}
		price := it.Price
		if len(it.Variants) > 0 {
			price = it.Variants[0].Price
			for _, v := range it.Variants {
				price = min(price, v.Price)
			}
			addGroup(it, MenuOptionGroup{Ref: it.Ref + ":variant", Name: "Choose one", Min: 1, Max: 1, Options: it.Variants}, price)
		}
		for _, g := range it.AddonGroups {
			addGroup(it, g, 0)
		}
		cat.Items = append(cat.Items, upItem{
			RefID: it.Ref, Title: it.Name, Available: it.InStock, SoldAtStore: true, Price: rupees(preTax(price, it.TaxRateBps)),
			CurrentStock: -1, CategoryRefIDs: []string{it.CategoryRef}, FulfillmentModes: []string{"delivery", "pickup"},
			FoodType: upFoodTypes[it.FoodType],
		})
		if it.TaxRateBps > 0 {
			byRate[it.TaxRateBps] = append(byRate[it.TaxRateBps], it.Ref)
		}
		if it.PackagingCharge > 0 {
			byPack[it.PackagingCharge] = append(byPack[it.PackagingCharge], it.Ref)
		}
	}
	packs := make([]int64, 0, len(byPack))
	for p := range byPack {
		packs = append(packs, p)
	}
	slices.Sort(packs)
	for _, p := range packs {
		cat.Charges = append(cat.Charges, upCharge{Code: fmt.Sprintf("PACK_%d", p), Title: "Packaging", Active: true,
			Structure:        upTaxStructure{Type: "fixed", ApplicableOn: "item.quantity", Value: rupees(p)},
			FulfillmentModes: []string{"delivery", "pickup"}, ItemRefIDs: byPack[p], ClearItems: true})
	}
	rates := make([]int, 0, len(byRate))
	for r := range byRate {
		rates = append(rates, r)
	}
	sort.Ints(rates)
	for _, r := range rates {
		half := float64(r) / 200 // bps → percent, halved
		for _, part := range []string{"CGST", "SGST"} {
			cat.Taxes = append(cat.Taxes, upTax{
				Code: fmt.Sprintf("%s_%d", part, r), Title: fmt.Sprintf("%s %.2f%%", part, half), Active: true,
				Structure:  upTaxStructure{Type: "percentage", ApplicableOn: "item.price", Value: half},
				ItemRefIDs: byRate[r], ClearItems: true,
			})
		}
	}
	return cat
}

func (u *UrbanPiper) PushMenu(ctx context.Context, c Conn, m Menu) error {
	return u.call(ctx, c, http.MethodPost, "/external/api/v1/inventory/locations/"+url.PathEscape(c.LocationRef)+"/", buildCatalogue(m))
}

type upAction struct {
	LocationRefID string   `json:"location_ref_id"`
	Platforms     []string `json:"platforms"`
	ItemRefIDs    []string `json:"item_ref_ids,omitempty"`
	Action        string   `json:"action"`
}

func action(on bool) string {
	if on {
		return "enable"
	}
	return "disable"
}

func (u *UrbanPiper) SetStock(ctx context.Context, c Conn, inStock, outOfStock []string) error {
	for _, batch := range []struct {
		ids []string
		on  bool
	}{{inStock, true}, {outOfStock, false}} {
		if len(batch.ids) == 0 {
			continue
		}
		if err := u.call(ctx, c, http.MethodPost, "/hub/api/v1/items/",
			upAction{LocationRefID: c.LocationRef, Platforms: c.Platforms, ItemRefIDs: batch.ids, Action: action(batch.on)}); err != nil {
			return err
		}
	}
	return nil
}

func (u *UrbanPiper) SetStoreOpen(ctx context.Context, c Conn, platforms []string, open bool) error {
	return u.call(ctx, c, http.MethodPost, "/hub/api/v1/location/",
		upAction{LocationRefID: c.LocationRef, Platforms: platforms, Action: action(open)})
}

var upStatusOut = map[string]string{
	StatusAccepted:   "Acknowledged",
	StatusReady:      "Food Ready",
	StatusDispatched: "Dispatched",
	StatusCompleted:  "Completed",
	StatusCancelled:  "Cancelled",
}

var upStatusIn = map[string]string{
	"placed":       StatusPlaced,
	"acknowledged": StatusAccepted,
	"food ready":   StatusReady,
	"dispatched":   StatusDispatched,
	"completed":    StatusCompleted,
	"cancelled":    StatusCancelled,
}

func (u *UrbanPiper) SetOrderStatus(ctx context.Context, c Conn, externalID, status, message string) error {
	s, ok := upStatusOut[status]
	if !ok {
		return Permanent("urbanpiper: no status for " + status)
	}
	if message == "" {
		message = "Updated from POS"
	}
	return u.call(ctx, c, http.MethodPut, "/external/api/v1/orders/"+url.PathEscape(externalID)+"/status/",
		map[string]string{"new_status": s, "message": message})
}

// flexID reads an ID sent as a JSON number or string.
type flexID string

func (f *flexID) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		*f = flexID(s)
		return nil
	}
	var n json.Number
	if err := json.Unmarshal(b, &n); err != nil {
		return err
	}
	*f = flexID(n.String())
	return nil
}

type upOption struct {
	Title string  `json:"title"`
	Price float64 `json:"price"`
}

type upWebhook struct {
	// Order relay
	Order *struct {
		Details struct {
			ID           flexID  `json:"id"`
			Channel      string  `json:"channel"`
			OrderState   string  `json:"order_state"`
			Created      int64   `json:"created"` // ms since epoch
			Subtotal     float64 `json:"order_subtotal"`
			Total        float64 `json:"order_total"`
			TotalTaxes   float64 `json:"total_taxes"`
			TotalCharges float64 `json:"total_charges"`
			Discount     float64 `json:"discount"`
			Instructions string  `json:"instructions"`
			ExtPlatforms []struct {
				Name string `json:"name"`
				ID   flexID `json:"id"`
			} `json:"ext_platforms"`
		} `json:"details"`
		Items []struct {
			MerchantID    string     `json:"merchant_id"`
			Title         string     `json:"title"`
			Quantity      float64    `json:"quantity"`
			Price         float64    `json:"price"`
			Total         float64    `json:"total"`
			OptionsToAdd  []upOption `json:"options_to_add"`
			Instructions  string     `json:"instructions"`
			OptionsRemove []upOption `json:"options_to_remove"`
		} `json:"items"`
		Payment []struct {
			Option string `json:"option"`
		} `json:"payment"`
	} `json:"order"`
	Customer *struct {
		Name    string `json:"name"`
		Phone   string `json:"phone"`
		Address *struct {
			Line1       string `json:"line_1"`
			Line2       string `json:"line_2"`
			SubLocality string `json:"sub_locality"`
			City        string `json:"city"`
			Pin         string `json:"pin"`
		} `json:"address"`
	} `json:"customer"`

	// Order status change and rider status
	OrderID      flexID `json:"order_id"`
	NewState     string `json:"new_state"`
	Message      string `json:"message"`
	DeliveryInfo *struct {
		CurrentState string `json:"current_state"`
		Person       struct {
			Name  string `json:"name"`
			Phone string `json:"phone"`
		} `json:"delivery_person_details"`
	} `json:"delivery_info"`
}

func (u *UrbanPiper) ParseWebhook(body []byte) ([]Event, error) {
	var w upWebhook
	if err := json.Unmarshal(body, &w); err != nil {
		return nil, Permanent("urbanpiper webhook: " + err.Error())
	}
	switch {
	case w.Order != nil:
		d := w.Order.Details
		if d.ID == "" {
			return nil, Permanent("urbanpiper webhook: order without id")
		}
		o := &OrderEvent{
			ExternalID: string(d.ID), Platform: strings.ToLower(d.Channel), Instructions: d.Instructions,
			Subtotal: minor(d.Subtotal), Discount: minor(d.Discount), Tax: minor(d.TotalTaxes), Charges: minor(d.TotalCharges),
			Total: minor(d.Total), PlacedAt: time.Now(),
			PricesExcludeTax: true, // the catalogue we push carries pre-tax prices
		}
		if d.Created > 0 {
			o.PlacedAt = time.UnixMilli(d.Created)
		}
		for _, p := range d.ExtPlatforms {
			if o.Platform == "" || strings.EqualFold(p.Name, o.Platform) {
				o.Platform, o.PlatformOrderID = strings.ToLower(p.Name), string(p.ID)
				break
			}
		}
		if len(w.Order.Payment) > 0 {
			o.PaymentMethod = w.Order.Payment[0].Option
		}
		if c := w.Customer; c != nil {
			o.CustomerName, o.CustomerPhone = c.Name, c.Phone
			if a := c.Address; a != nil {
				var parts []string
				for _, p := range []string{a.Line1, a.Line2, a.SubLocality, a.City, a.Pin} {
					if p = strings.TrimSpace(p); p != "" {
						parts = append(parts, p)
					}
				}
				o.CustomerAddress = strings.Join(parts, ", ")
			}
		}
		for _, it := range w.Order.Items {
			var notes []string
			unit := it.Price
			for _, op := range it.OptionsToAdd {
				notes = append(notes, "+ "+op.Title)
				unit += op.Price // paid add-ons are part of the line's price
			}
			for _, op := range it.OptionsRemove {
				notes = append(notes, "− "+op.Title)
			}
			if s := strings.TrimSpace(it.Instructions); s != "" {
				notes = append(notes, s)
			}
			o.Lines = append(o.Lines, OrderLineEvent{
				ItemRef: it.MerchantID, Name: it.Title, Quantity: it.Quantity, UnitPrice: minor(unit), Total: minor(it.Total),
				Note: strings.Join(notes, "; "),
			})
		}
		return []Event{{Order: o}}, nil
	case w.DeliveryInfo != nil && w.OrderID != "":
		return []Event{{Rider: &RiderEvent{ExternalID: string(w.OrderID), Status: w.DeliveryInfo.CurrentState,
			Name: w.DeliveryInfo.Person.Name, Phone: w.DeliveryInfo.Person.Phone}}}, nil
	case w.NewState != "" && w.OrderID != "":
		st, ok := upStatusIn[strings.ToLower(strings.TrimSpace(w.NewState))]
		if !ok {
			return nil, nil
		}
		return []Event{{Status: &StatusEvent{ExternalID: string(w.OrderID), Status: st, Message: w.Message}}}, nil
	}
	return nil, nil
}
