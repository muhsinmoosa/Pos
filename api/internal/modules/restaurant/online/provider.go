// Package online connects restaurant outlets to online ordering platforms (Swiggy, Zomato, ...) through a provider.
//
// A provider is the service the POS talks to: an aggregator such as UrbanPiper, which relays to the platforms,
// or "sandbox" for trying the flow without one. Direct Swiggy or Zomato integrations can be added later as more
// providers, without changing the rest of the package.
//
// What it does:
//   - Menu: the dishes an outlet lists online are pushed to the provider (the whole menu, debounced, because
//     Zomato hides the restaurant from search for a moment on every menu update).
//   - Availability: a dish is sold out online when staff switch it off at the outlet or its ingredients run out
//     (recipe-driven, worked out by the restaurant module). Only changes are sent (restaurant_channel_item_state).
//   - Orders: the provider calls the outlet's webhook URL; the order lands in the restaurant's orders like any
//     other and goes through the kitchen (KOT). Status changes go back to the provider.
//
// Calls to providers go through restaurant_channel_jobs and are retried with backoff by Worker, in order per
// connection. Item reference IDs sent to providers are our menu item UUIDs.
//
// This package doesn't import the restaurant module: the module implements Restaurant and calls MenuChanged,
// StockChanged and EnqueueOrderStatus.
package online

import (
	"context"
	"errors"
	"time"
)

// Restaurant is what this package needs from the restaurant module.
type Restaurant interface {
	// OnlineMenu lists the outlet's active dishes with category, price and whether they can be ordered now.
	OnlineMenu(ctx context.Context, storeID string) ([]MenuItem, error)
	// IngestOrder records an order a provider sent. Sending the same order again changes nothing (created false).
	IngestOrder(ctx context.Context, c Conn, e OrderEvent, payload []byte) (id string, created bool, err error)
	// ApplyStatus records a status change made on the provider's side; orders only move forward.
	ApplyStatus(ctx context.Context, c Conn, e StatusEvent) error
	ApplyRider(ctx context.Context, c Conn, e RiderEvent) error
}

// Order statuses, in order. Cancelled can follow any of the first three.
const (
	StatusPlaced     = "placed"
	StatusAccepted   = "accepted"
	StatusReady      = "ready"
	StatusDispatched = "dispatched"
	StatusCompleted  = "completed"
	StatusCancelled  = "cancelled"
)

// Platforms a connection can sell on.
var Platforms = []string{"swiggy", "zomato"}

// Conn is a connection as providers see it: the store's ID at the provider and the decrypted credentials.
type Conn struct {
	ID          string
	StoreID     string
	BusinessID  string
	Provider    string
	LocationRef string
	Platforms   []string
	Credentials map[string]string
}

// MenuItem is one dish on the online menu. Prices are minor units of the business currency.
type MenuItem struct {
	Ref         string // menu item ID
	Name        string
	SKU         string // the item's short code
	CategoryRef string // category ID, or "uncategorized"
	Category    string
	Price       int64
	TaxRateBps  int
	FoodType    string // veg | non_veg | egg (platforms show the marker)
	InStock     bool
	// PackagingCharge per portion (platforms add it to the bill).
	PackagingCharge int64
	// Variants (half/full, sizes): the dish is sold as one of them, at its price. Empty = sold at Price.
	Variants []MenuOption
	// AddonGroups are choices on the dish (extra cheese) priced on top.
	AddonGroups []MenuOptionGroup
}

// MenuOption is a variant or an add-on.
type MenuOption struct {
	Ref   string
	Name  string
	Price int64
}

type MenuOptionGroup struct {
	Ref      string
	Name     string
	Min, Max int
	Options  []MenuOption
}

type Menu struct {
	Currency         string
	PricesIncludeTax bool
	Items            []MenuItem
}

// Event is one thing a webhook told us. Exactly one field is set.
type Event struct {
	Order  *OrderEvent
	Status *StatusEvent
	Rider  *RiderEvent
}

type OrderEvent struct {
	ExternalID      string
	Platform        string
	PlatformOrderID string
	PlacedAt        time.Time
	CustomerName    string
	CustomerPhone   string
	CustomerAddress string
	Instructions    string
	PaymentMethod   string
	// PricesExcludeTax: line prices are before tax (UrbanPiper sends the pre-tax catalogue price back). Otherwise
	// they are read the way the business enters prices.
	PricesExcludeTax bool
	Lines            []OrderLineEvent
	Subtotal         int64
	Discount         int64
	Tax              int64
	Charges          int64
	Total            int64
}

type OrderLineEvent struct {
	ItemRef   string // our menu item ID when the item came from our menu
	Name      string
	Quantity  float64
	UnitPrice int64 // per unit, add-ons included
	Total     int64
	Note      string // options and add-ons
}

// StatusEvent is a status change made on the provider's or platform's side (cancelled by the customer, picked up, ...).
type StatusEvent struct {
	ExternalID string
	Status     string // one of the Status* constants
	Message    string
}

type RiderEvent struct {
	ExternalID string
	Status     string // free text from the provider: assigned, at_store, out_for_delivery, delivered, ...
	Name       string
	Phone      string
}

// Provider is an ordering service the POS integrates with.
type Provider interface {
	// CredentialFields are the credential keys the connection needs (all required).
	CredentialFields() []string
	// NeedsLocationRef reports whether connections must set the store's ID at the provider.
	NeedsLocationRef() bool
	PushMenu(ctx context.Context, c Conn, m Menu) error
	SetStock(ctx context.Context, c Conn, inStock, outOfStock []string) error
	SetStoreOpen(ctx context.Context, c Conn, platforms []string, open bool) error
	SetOrderStatus(ctx context.Context, c Conn, externalID, status, message string) error
	// ParseWebhook reads a webhook body. Unknown kinds of notification return no events and no error.
	ParseWebhook(body []byte) ([]Event, error)
}

// ErrPermanent marks a provider error that retrying won't fix (bad credentials, rejected payload).
var ErrPermanent = errors.New("permanent")

type permanentError struct{ msg string }

func (e *permanentError) Error() string        { return e.msg }
func (e *permanentError) Is(target error) bool { return target == ErrPermanent }

// Permanent wraps msg as an error that is not retried.
func Permanent(msg string) error { return &permanentError{msg: msg} }
