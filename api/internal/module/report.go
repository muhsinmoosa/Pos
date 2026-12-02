package module

import (
	"context"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/tax"
)

// Reporter is optional: a module whose sales should count in the core reports (sales summary, tax, HSN summary,
// GSTR-1, CSV exports) lists them as Documents. The core then builds every report the same way for a supermarket,
// a restaurant or both together.
type Reporter interface {
	Documents(ctx context.Context, q Querier, f ReportFilter) ([]Document, error)
}

// DocumentFinder is optional: a module that can look up one of its documents by ID (a sale's or a refund's) lets
// the core act on it without a date range: e-invoices (IRN, ZATCA QR) and accounting links use it.
type DocumentFinder interface {
	Document(ctx context.Context, q Querier, businessID, id string) (Document, error) // apperr.ErrNotFound when unknown
}

// ReportFilter: one business, optionally some of its stores, [From, To).
type ReportFilter struct {
	BusinessID string
	StoreIDs   []string // empty = all
	From, To   time.Time
}

// Document is a finished sale (invoice) or a refund (credit note). Credit notes carry positive amounts; the
// reports subtract them.
type Document struct {
	Module        string       `json:"module"`
	Kind          string       `json:"kind"` // invoice | credit_note
	ID            string       `json:"id"`
	StoreID       string       `json:"storeId"`
	No            string       `json:"no"`
	Date          time.Time    `json:"date"`
	Channel       string       `json:"channel"` // counter, dine_in, takeaway, delivery, online…
	StaffID       string       `json:"staffId"`
	CustomerID    string       `json:"customerId"`
	CustomerName  string       `json:"customerName"`
	CustomerTaxID string       `json:"customerTaxId"` // set → B2B
	PlaceOfSupply string       `json:"placeOfSupply"` // buyer's region, or the seller's for walk-ins
	SellerRegion  string       `json:"sellerRegion"`
	OriginalNo    string       `json:"originalNo"` // credit notes: the invoice refunded
	Discount      int64        `json:"discount"`
	Charges       int64        `json:"charges"` // service, packaging, delivery (included in Total)
	RoundOff      int64        `json:"roundOff"`
	Total         int64        `json:"total"`
	Lines         []DocLine    `json:"lines"`
	Payments      []DocPayment `json:"payments"`
}

type DocLine struct {
	ItemID     string       `json:"itemId"`
	Name       string       `json:"name"`
	Category   string       `json:"category"`
	TaxCode    string       `json:"taxCode"` // HSN / SAC
	Unit       string       `json:"unit"`
	QtyMilli   int64        `json:"qtyMilli"`
	Taxable    int64        `json:"taxable"`
	Tax        int64        `json:"tax"`
	Total      int64        `json:"total"`
	Cost       int64        `json:"cost"` // cost of goods for margin, 0 when unknown
	Components []tax.Amount `json:"components"`
}

type DocPayment struct {
	Method string `json:"method"`
	Amount int64  `json:"amount"`
}
