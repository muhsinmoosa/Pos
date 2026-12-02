// Package einvoice registers invoices with tax authorities, or makes the QR codes they require, so other
// countries plug in next to India:
//   - India (IRN): B2B invoices and credit notes are sent to the Invoice Registration Portal through a GST Suvidha
//     Provider (GSP), which answers with the IRN, an acknowledgement and a signed QR code; an e-way bill can then be
//     made from the IRN. Provider is that GSP; Sandbox fakes it for development and tests.
//   - Saudi Arabia (ZATCA phase 1): every simplified (B2C) invoice prints a QR code holding seller, VAT number, time,
//     total and VAT as base64 TLV. That needs no provider: ZatcaQR makes it.
package einvoice

import (
	"context"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Kinds of e-invoice, by country.
const (
	KindIndiaIRN = "in_irn"
	KindZatcaQR  = "sa_zatca"
)

// KindFor is the e-invoice scheme of a country, "" when none is built in.
func KindFor(country string) string {
	switch country {
	case "IN":
		return KindIndiaIRN
	case "SA":
		return KindZatcaQR
	}
	return ""
}

// Party is the seller or the buyer as the tax authority wants them.
type Party struct {
	Name      string
	LegalName string
	TaxID     string // GSTIN, VAT number
	Region    string // state code (India: "32")
	Address   string
}

// Request is one document to register.
type Request struct {
	Seller   Party
	Buyer    Party
	Currency string
	Doc      module.Document
	// UserName is the business's API user at the provider (the GSP user for its GSTIN).
	UserName string
}

// Result is what the authority gave back.
type Result struct {
	IRN      string
	AckNo    string
	AckDate  time.Time
	SignedQR string // the text the printed QR code holds
}

// EWayInput: how the goods travel.
type EWayInput struct {
	DistanceKm    int    `json:"distanceKm"`
	TransportMode string `json:"transportMode"` // road, rail, air, ship
	TransporterID string `json:"transporterId"`
	VehicleNo     string `json:"vehicleNo"`
}

type EWayResult struct {
	No         string
	Date       time.Time
	ValidUntil time.Time
}

// Provider registers documents with an e-invoicing authority (a GSP for India's IRP).
type Provider interface {
	Generate(ctx context.Context, r Request) (Result, error)
	Cancel(ctx context.Context, r Request, irn, reason string) error
	EWayBill(ctx context.Context, r Request, irn string, in EWayInput) (EWayResult, error)
}
