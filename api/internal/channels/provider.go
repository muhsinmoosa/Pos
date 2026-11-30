// Package channels connects stores to online ordering platforms (Swiggy, Zomato, ...) through a provider.
//
// A provider is the service the POS talks to: an aggregator such as UrbanPiper, which relays to the platforms,
// or "sandbox" for trying the flow without one. Direct Swiggy or Zomato integrations can be added later as more
// providers, without changing the rest of the module.
//
// What the module does:
//   - Menu: the products a store lists online are pushed to the provider (the whole menu, debounced, because
//     Zomato hides the restaurant from search for a moment on every menu update).
//   - Availability: an item is sold out online when staff switch it off, or when store stock reaches 0 (if the
//     item syncs stock). Only changes are sent (channel_item_state).
//   - Orders: the provider calls the store's webhook URL. Orders appear in the POS; staff accept (stock is deducted),
//     mark ready, and so on. Each status is sent back to the provider.
//
// Calls to providers go through channel_jobs and are retried with backoff by Worker, in order per connection.
// Item reference IDs sent to providers are our product UUIDs.
package channels

import (
	"context"
	"errors"
	"time"
)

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

// MenuItem is one product on the online menu. Prices are minor units of the business currency.
type MenuItem struct {
	Ref         string // product ID
	Name        string
	SKU         string
	CategoryRef string // category ID, or "uncategorized"
	Category    string
	Price       int64
	TaxRateBps  int
	InStock     bool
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
	Lines           []OrderLineEvent
	Subtotal        int64
	Discount        int64
	Tax             int64
	Charges         int64
	Total           int64
}

type OrderLineEvent struct {
	ItemRef   string // our product ID when the item came from our menu
	Name      string
	Quantity  float64
	UnitPrice int64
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
