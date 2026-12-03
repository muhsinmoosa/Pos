// Package sales records till sales, refunds and exchanges, holds bills, lists sales as documents for the core
// reports, and builds the daily report.
//
// Sales and refunds carry IDs made by the till, so a till that lost its connection can resend safely: the same
// ID returns the first result. Prices come from the server (the customer's price list, else the store price, else
// the product price), as do promotions, tax and the round-off; the till's totals are only an estimate (POST
// sales/quote gives the server's). Stock may go negative: the till never refuses a sale for stock, except expired
// batches when the business blocks them.
package sales

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/catalog"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/promo"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/settings"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/stock"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

type Service struct {
	pool *pgxpool.Pool
	biz  *business.Service
	now  func() time.Time
}

func NewService(pool *pgxpool.Pool, biz *business.Service) *Service {
	return &Service{pool: pool, biz: biz, now: time.Now}
}

type LineInput struct {
	ProductID string  `json:"productId"`
	Quantity  float64 `json:"quantity"` // base units, or packs when packId is set; ignored for scale labels
	PackID    string  `json:"packId"`   // one of the product's extra barcodes (a pack)
	ScanCode  string  `json:"scanCode"` // a weighing-scale label: product and weight (or price) come from it
	Discount  int64   `json:"discount"`
}

type PaymentInput struct {
	Method    string `json:"method"`
	Amount    int64  `json:"amount"`
	Reference string `json:"reference"`
	// "voucher": the gift voucher or store-credit code.
	VoucherCode string `json:"voucherCode"`
	// "card"/"upi" taken on a terminal or a dynamic QR: the core payment intent that succeeded.
	IntentID string `json:"intentId"`
}

// BillDiscount is taken off the whole bill: an amount, or a percent in basis points. It is spread over the lines
// (in proportion to what is left of each) before tax.
type BillDiscount struct {
	Amount     int64 `json:"amount"`
	PercentBps int   `json:"percentBps"`
}

type Input struct {
	ID            string         `json:"id"`
	Lines         []LineInput    `json:"lines"`
	Payments      []PaymentInput `json:"payments"`
	CustomerID    string         `json:"customerId"`
	CustomerName  string         `json:"customerName"`
	CustomerPhone string         `json:"customerPhone"`
	Note          string         `json:"note"`
	OccurredAt    *time.Time     `json:"occurredAt"`
	BillDiscount  *BillDiscount  `json:"billDiscount"`
	CouponCodes   []string       `json:"couponCodes"`
	ApprovalPin   string         `json:"approvalPin"` // a manager's PIN for discounts above the business's threshold
	HeldBillID    string         `json:"heldBillId"`  // the held bill this sale finishes (deleted with it)
}

// "account" puts the sale on the customer's credit; "exchange" is credit from items returned in an exchange.
// "points" pays with the customer's loyalty points, "voucher" with a gift voucher or store credit.
var methods = map[string]bool{"cash": true, "card": true, "upi": true, "other": true, "account": true, "points": true, "voucher": true}

const (
	maxLines        = 500
	maxOfflineDelay = 30 * 24 * time.Hour
)

// LinePack is a pack sold on a line (a case of 12): Count packs of Size base units at Price each.
type LinePack struct {
	Label string  `json:"label"`
	Size  float64 `json:"size"`
	Count float64 `json:"count"`
	Price int64   `json:"price"`
}

// Line is one computed sale line. Quantity is in base units (what refunds and stock use).
type Line struct {
	ID               string            `json:"id"`
	ProductID        string            `json:"productId"`
	Name             string            `json:"name"`
	SKU              string            `json:"sku"`
	Barcode          string            `json:"barcode"`
	Unit             string            `json:"unit"`
	Attributes       map[string]string `json:"attributes"`
	Quantity         float64           `json:"quantity"`
	UnitPrice        int64             `json:"unitPrice"`
	Pack             *LinePack         `json:"pack"`
	MRP              *int64            `json:"mrp"`
	Gross            int64             `json:"gross"`         // quantity × price
	PromoDiscount    int64             `json:"promoDiscount"` // from promotions
	Promotions       []promo.Applied   `json:"promotions"`
	Discount         int64             `json:"discount"`     // typed at the till for this line
	BillDiscount     int64             `json:"billDiscount"` // this line's share of the bill discount
	TaxRateBps       int               `json:"taxRateBps"`
	TaxRateID        *string           `json:"taxRateId"`
	TaxRateName      string            `json:"taxRateName"`
	TaxCode          string            `json:"taxCode"`
	Taxable          int64             `json:"taxable"`
	Tax              int64             `json:"tax"`
	Components       []tax.Amount      `json:"components"`
	Total            int64             `json:"total"`
	RefundedQuantity float64           `json:"refundedQuantity"`

	qtyMilli      int64
	refundedMilli int64
	categoryID    string
	unitCost      int64
	rate          tax.Rate
	packMilli     int64
	packCount     int64
	label         *settings.Label
}

type Payment struct {
	Method      string `json:"method"`
	Amount      int64  `json:"amount"`
	Reference   string `json:"reference"`
	VoucherCode string `json:"voucherCode"`
	IntentID    string `json:"intentId"`
}

type RefundLine struct {
	LineID   string  `json:"lineId"`
	Quantity float64 `json:"quantity"`
	Taxable  int64   `json:"taxable"`
	Tax      int64   `json:"tax"`
	Amount   int64   `json:"amount"`
}

type Refund struct {
	ID           string       `json:"id"`
	SaleID       string       `json:"saleId"`
	Number       int64        `json:"number"`
	CreditNoteNo string       `json:"creditNoteNo"`
	Amount       int64        `json:"amount"` // round-off included
	Taxable      int64        `json:"taxable"`
	Tax          int64        `json:"tax"`
	RoundOff     int64        `json:"roundOff"`
	Credited     int64        `json:"credited"` // exchanges: the part put toward the new sale
	Method       string       `json:"method"`
	VoucherCode  string       `json:"voucherCode"` // refunds to a voucher or as store credit: print the code
	Reason       string       `json:"reason"`
	Lines        []RefundLine `json:"lines"`
	UserID       string       `json:"userId"`
	ApprovedBy   *string      `json:"approvedBy"`
	CreatedAt    time.Time    `json:"createdAt"`
}

// SellerInfo is who sold, as printed on the invoice the day of the sale.
type SellerInfo struct {
	Name             string `json:"name"`
	LegalName        string `json:"legalName"`
	TaxID            string `json:"taxId"`
	TaxIDLabel       string `json:"taxIdLabel"`
	Region           string `json:"region"`
	Address          string `json:"address"`
	FoodLicence      string `json:"foodLicence"`
	StoreName        string `json:"storeName"`
	StoreCode        string `json:"storeCode"`
	Currency         string `json:"currency"`
	PricesIncludeTax bool   `json:"pricesIncludeTax"`
}

func sellerInfo(se business.Seller) SellerInfo {
	return SellerInfo{Name: se.Name, LegalName: se.LegalName, TaxID: se.TaxID, TaxIDLabel: se.TaxIDLabel, Region: se.Region,
		Address: se.Address, FoodLicence: se.FoodLicence, StoreName: se.StoreName, StoreCode: se.StoreCode, Currency: se.Currency,
		PricesIncludeTax: se.PricesIncludeTax}
}

type Sale struct {
	ID            string       `json:"id"`
	StoreID       string       `json:"storeId"`
	Number        int64        `json:"number"`
	ReceiptNo     string       `json:"receiptNo"`
	Status        string       `json:"status"`
	OccurredAt    time.Time    `json:"occurredAt"`
	CreatedAt     time.Time    `json:"createdAt"`
	CashierID     string       `json:"cashierId"`
	CashierName   string       `json:"cashierName"`
	CustomerID    *string      `json:"customerId"`
	CustomerName  string       `json:"customerName"`
	CustomerPhone string       `json:"customerPhone"`
	CustomerTaxID string       `json:"customerTaxId"`
	PlaceOfSupply string       `json:"placeOfSupply"`
	InterRegion   bool         `json:"interRegion"`
	Seller        *SellerInfo  `json:"seller"` // null for sales made before invoices carried it
	Note          string       `json:"note"`
	Lines         []Line       `json:"lines"`
	Subtotal      int64        `json:"subtotal"` // sum of line amounts before discounts
	PromoDiscount int64        `json:"promoDiscount"`
	BillDiscount  int64        `json:"billDiscount"`
	Discount      int64        `json:"discount"` // every discount: promotions, lines and the bill
	Tax           int64        `json:"tax"`
	TaxSummary    []tax.Amount `json:"taxSummary"` // by component and rate (CGST 9%, SGST 9%…)
	RoundOff      int64        `json:"roundOff"`
	Total         int64        `json:"total"` // amount due, round-off included
	Paid          int64        `json:"paid"`
	Change        int64        `json:"change"`
	Payments      []Payment    `json:"payments"`
	CouponCodes   []string     `json:"couponCodes"`
	ApprovedBy    *string      `json:"approvedBy"`
	ExchangeOf    *string      `json:"exchangeOf"`
	PointsEarned  int64        `json:"pointsEarned"`
	// The e-invoice registered for it (India IRN + signed QR for B2B, Saudi ZATCA QR), when e-invoicing is on.
	EInvoice *business.EInvoice `json:"einvoice"`
	Refunded int64              `json:"refunded"`
	Refunds  []Refund           `json:"refunds"`
	// Quotes only: the discounts need a manager's PIN.
	NeedsApproval bool `json:"needsApproval,omitempty"`

	businessID string
}

func status(total, refunded int64) string {
	switch {
	case refunded <= 0:
		return "completed"
	case refunded >= total:
		return "refunded"
	default:
		return "partially_refunded"
	}
}

// validate checks the input; payments may be left out for quotes and for exchanges the returned items pay for.
func (in *Input) validate(now time.Time, needPayments bool) error {
	if !apperr.IsUUID(in.ID) {
		return apperr.Invalidf("id", "a UUID made by the till")
	}
	in.ID = strings.ToLower(in.ID)
	if len(in.Lines) == 0 || len(in.Lines) > maxLines {
		return apperr.Invalidf("lines", fmt.Sprintf("1–%d lines", maxLines))
	}
	for i, l := range in.Lines {
		f := fmt.Sprintf("lines[%d]", i)
		if l.ScanCode != "" {
			if len(l.ScanCode) > 64 {
				return apperr.Invalidf(f+".scanCode", "too long")
			}
		} else {
			if !apperr.IsUUID(l.ProductID) {
				return apperr.Invalidf(f+".productId", "unknown product")
			}
			if m, ok := qty.ToMilli(l.Quantity); !ok || m <= 0 {
				return apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
			}
		}
		if l.PackID != "" && !apperr.IsUUID(l.PackID) {
			return apperr.Invalidf(f+".packId", "unknown pack")
		}
		if l.Discount < 0 {
			return apperr.Invalidf(f+".discount", "0 or more")
		}
	}
	if (needPayments && len(in.Payments) == 0) || len(in.Payments) > 10 {
		return apperr.Invalidf("payments", "1–10 payments")
	}
	for i, p := range in.Payments {
		if !methods[p.Method] {
			return apperr.Invalidf(fmt.Sprintf("payments[%d].method", i), "cash, card, upi, account, points, voucher or other")
		}
		if p.Amount <= 0 {
			return apperr.Invalidf(fmt.Sprintf("payments[%d].amount", i), "more than 0")
		}
		if utf8.RuneCountInString(p.Reference) > 100 {
			return apperr.Invalidf(fmt.Sprintf("payments[%d].reference", i), "too long")
		}
		in.Payments[i].VoucherCode = strings.ToUpper(strings.TrimSpace(p.VoucherCode))
		if p.Method == "voucher" && (in.Payments[i].VoucherCode == "" || len(in.Payments[i].VoucherCode) > 40) {
			return apperr.Invalidf(fmt.Sprintf("payments[%d].voucherCode", i), "the voucher's code")
		}
		if p.IntentID != "" && (len(p.IntentID) > 64 || (p.Method != "card" && p.Method != "upi")) {
			return apperr.Invalidf(fmt.Sprintf("payments[%d].intentId", i), "only card and UPI payments have one")
		}
	}
	if in.CustomerID != "" && !apperr.IsUUID(in.CustomerID) {
		return apperr.Invalidf("customerId", "unknown customer")
	}
	if in.HeldBillID != "" && !apperr.IsUUID(in.HeldBillID) {
		return apperr.Invalidf("heldBillId", "unknown held bill")
	}
	if b := in.BillDiscount; b != nil {
		if b.Amount < 0 || b.PercentBps < 0 || b.PercentBps > 10000 || (b.Amount > 0 && b.PercentBps > 0) {
			return apperr.Invalidf("billDiscount", "an amount or a percent (0–10000 basis points)")
		}
	}
	if len(in.CouponCodes) > 5 {
		return apperr.Invalidf("couponCodes", "at most 5")
	}
	codes := []string{}
	for _, c := range in.CouponCodes {
		if c = strings.ToUpper(strings.TrimSpace(c)); c != "" && len(c) <= 30 {
			codes = append(codes, c)
		}
	}
	in.CouponCodes = codes
	in.CustomerName, in.CustomerPhone, in.Note = strings.TrimSpace(in.CustomerName), strings.TrimSpace(in.CustomerPhone), strings.TrimSpace(in.Note)
	if utf8.RuneCountInString(in.CustomerName) > 120 || utf8.RuneCountInString(in.CustomerPhone) > 40 || utf8.RuneCountInString(in.Note) > 500 {
		return apperr.Invalidf("note", "too long")
	}
	if in.OccurredAt == nil {
		in.OccurredAt = &now
	} else if in.OccurredAt.After(now.Add(5*time.Minute)) || in.OccurredAt.Before(now.Add(-maxOfflineDelay)) {
		return apperr.Invalidf("occurredAt", "within the last 30 days")
	}
	return nil
}

// priced is a sale worked out by the server, before it is stored.
type priced struct {
	businessID    string
	seller        business.Seller
	settings      settings.Settings
	customer      *business.Customer
	inter         bool
	placeOfSupply string
	lines         []Line
	subtotal      int64
	promoOff      int64
	manual        int64 // line discounts + bill discount, typed at the till
	bill          int64
	tax           int64
	roundOff      int64
	total         int64
	needsApproval bool
}

type productRow struct {
	name, sku, barcode, unit string
	price, cost              int64
	bps                      int
	rateID                   *string
	taxCode                  string
	categoryID               *string
	mrp                      *int64
	attrs                    map[string]string
	parent                   bool
}

// price works out a sale: lines with promotions, discounts and tax, the bill's totals and round-off.
func (s *Service) price(ctx context.Context, tx pgx.Tx, storeID string, in *Input) (*priced, error) {
	seller, err := s.biz.Seller(ctx, tx, storeID)
	if err != nil {
		return nil, err
	}
	p := &priced{businessID: seller.ID, seller: seller, placeOfSupply: seller.Region}
	if p.settings, err = settings.Load(ctx, tx, seller.ID); err != nil {
		return nil, err
	}
	var priceList *string
	if in.CustomerID != "" {
		c, err := s.biz.CustomerForSale(ctx, tx, seller.ID, in.CustomerID)
		if err != nil {
			return nil, err
		}
		p.customer = &c
		if c.Region != "" {
			p.placeOfSupply = c.Region
		}
		p.inter = tax.InterRegion(seller.Region, c.Region)
		err = tx.QueryRow(ctx, `SELECT price_list_id FROM retail_customer_price_lists WHERE customer_id = $1`, c.ID).Scan(&priceList)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
	}

	// Which product (and pack) each line is.
	type resolved struct {
		productID string
		packID    string
		label     *settings.Label
	}
	res := make([]resolved, len(in.Lines))
	ids, packIDs := []string{}, []string{}
	for i, li := range in.Lines {
		r := resolved{productID: strings.ToLower(li.ProductID), packID: strings.ToLower(li.PackID)}
		if li.ScanCode != "" {
			rv, err := catalog.Resolve(ctx, tx, seller.ID, p.settings.Scale, li.ScanCode)
			if errors.Is(err, apperr.ErrNotFound) {
				return nil, apperr.Invalidf(fmt.Sprintf("lines[%d].scanCode", i), "unknown code")
			}
			if err != nil {
				return nil, err
			}
			r.productID, r.label = rv.ProductID, rv.Label
			if rv.Pack != nil {
				r.packID = rv.Pack.ID
			}
			if m, ok := qty.ToMilli(li.Quantity); rv.Label == nil && (!ok || m <= 0) {
				in.Lines[i].Quantity = 1 // a product or pack barcode sent as a scan: one of it
			}
		}
		res[i] = r
		ids = append(ids, r.productID)
		if r.packID != "" {
			packIDs = append(packIDs, r.packID)
		}
	}
	products := map[string]productRow{}
	rows, err := tx.Query(ctx, `SELECT p.id, p.name, p.sku, p.barcode, p.unit, COALESCE(pl.price, i.price_override, zp.price, p.price), p.cost,
		p.tax_rate_bps, p.tax_rate_id, p.tax_code, p.category_id, p.mrp, p.attributes, jsonb_array_length(p.variant_options) > 0
		FROM retail_products p LEFT JOIN retail_inventory i ON i.store_id = $2 AND i.product_id = p.id
		LEFT JOIN retail_price_list_items pl ON pl.price_list_id = $4 AND pl.product_id = p.id
		LEFT JOIN retail_store_zones sz ON sz.store_id = $2
		LEFT JOIN retail_zone_prices zp ON zp.zone_id = sz.zone_id AND zp.product_id = p.id
		WHERE p.business_id = $1 AND p.id = ANY($3::uuid[])`, seller.ID, storeID, ids, priceList)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id string
		var r productRow
		if err := rows.Scan(&id, &r.name, &r.sku, &r.barcode, &r.unit, &r.price, &r.cost, &r.bps, &r.rateID, &r.taxCode,
			&r.categoryID, &r.mrp, &r.attrs, &r.parent); err != nil {
			rows.Close()
			return nil, err
		}
		products[id] = r
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	type packRow struct {
		productID, label string
		milli            int64
		price            *int64
	}
	packs := map[string]packRow{}
	if len(packIDs) > 0 {
		rows, err := tx.Query(ctx, `SELECT id, product_id, label, pack_milli, price FROM retail_product_barcodes
			WHERE business_id = $1 AND id = ANY($2::uuid[])`, seller.ID, packIDs)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id string
			var r packRow
			if err := rows.Scan(&id, &r.productID, &r.label, &r.milli, &r.price); err != nil {
				rows.Close()
				return nil, err
			}
			packs[id] = r
		}
		rows.Close()
	}

	rates := map[string]tax.Rate{}
	p.lines = make([]Line, len(in.Lines))
	for i, li := range in.Lines {
		f := fmt.Sprintf("lines[%d]", i)
		r := res[i]
		pr, ok := products[r.productID]
		if !ok {
			return nil, apperr.Invalidf(f+".productId", "unknown product")
		}
		if pr.parent {
			return nil, apperr.Invalidf(f+".productId", "choose a variant of "+pr.name)
		}
		l := Line{ProductID: r.productID, Name: pr.name, SKU: pr.sku, Barcode: pr.barcode, Unit: pr.unit, UnitPrice: pr.price,
			MRP: pr.mrp, Attributes: pr.attrs, TaxRateBps: pr.bps, TaxRateID: pr.rateID, TaxCode: pr.taxCode, unitCost: pr.cost,
			label: r.label, Promotions: []promo.Applied{}}
		if pr.categoryID != nil {
			l.categoryID = *pr.categoryID
		}
		if l.Attributes == nil {
			l.Attributes = map[string]string{}
		}
		switch {
		case r.packID != "":
			pk, ok := packs[r.packID]
			if !ok || pk.productID != r.productID {
				return nil, apperr.Invalidf(f+".packId", "not a pack of this product")
			}
			count, _ := qty.ToMilli(li.Quantity)
			l.packMilli, l.packCount = pk.milli, count
			l.qtyMilli = money.DivRound(count*pk.milli, 1000)
			if l.qtyMilli <= 0 {
				return nil, apperr.Invalidf(f+".quantity", "too small for this pack")
			}
			packPrice := qty.Amount(pr.price, pk.milli)
			if pk.price != nil {
				packPrice = *pk.price
			}
			l.Gross = qty.Amount(packPrice, count)
			l.Pack = &LinePack{Label: pk.label, Size: qty.FromMilli(pk.milli), Count: qty.FromMilli(count), Price: packPrice}
		case r.label != nil && r.label.IsPrice:
			l.Gross = r.label.Price
			l.qtyMilli = 1000
			if pr.price > 0 {
				l.qtyMilli = max(1, money.DivRound(r.label.Price*1000, pr.price))
			}
		case r.label != nil:
			l.qtyMilli = r.label.Milli
			l.Gross = qty.Amount(pr.price, l.qtyMilli)
		default:
			l.qtyMilli, _ = qty.ToMilli(li.Quantity)
			l.Gross = qty.Amount(pr.price, l.qtyMilli)
		}
		l.Quantity = qty.FromMilli(l.qtyMilli)
		l.rate = tax.Legacy(pr.bps)
		if pr.rateID != nil {
			rt, ok := rates[*pr.rateID]
			if !ok {
				var found bool
				if rt, found, err = s.biz.TaxRate(ctx, tx, seller.ID, *pr.rateID); err != nil {
					return nil, err
				}
				if !found {
					rt = tax.Legacy(pr.bps)
				}
				rates[*pr.rateID] = rt
			}
			l.rate = rt
		}
		l.TaxRateName = l.rate.Name
		l.TaxRateBps = l.rate.TotalBps(p.inter)
		p.lines[i] = l
	}

	// Promotions, on the gross amounts, at the sale's local time.
	tz, err := s.storeTZ(ctx, storeID)
	if err != nil {
		return nil, err
	}
	promos, err := catalog.ActivePromotions(ctx, tx, seller.ID, storeID)
	if err != nil {
		return nil, err
	}
	if len(promos) > 0 {
		pl := make([]promo.Line, len(p.lines))
		for i, l := range p.lines {
			unit := l.UnitPrice
			if l.Pack != nil || (l.label != nil && l.label.IsPrice) {
				unit = money.DivRound(l.Gross*1000, l.qtyMilli)
			}
			pl[i] = promo.Line{ProductID: l.ProductID, CategoryID: l.categoryID, Milli: l.qtyMilli, UnitPrice: unit, Gross: l.Gross}
		}
		for i, a := range promo.Apply(pl, promos, in.OccurredAt.In(tz), in.CouponCodes) {
			if a != nil {
				p.lines[i].PromoDiscount = a.Amount
				p.lines[i].Promotions = []promo.Applied{*a}
			}
		}
	}

	// Line discounts, then the bill discount spread over what is left of each line.
	var base int64
	for i := range p.lines {
		l := &p.lines[i]
		d := in.Lines[i].Discount
		if d > l.Gross-l.PromoDiscount {
			return nil, apperr.Invalidf(fmt.Sprintf("lines[%d].discount", i), "more than the line amount")
		}
		l.Discount = d
		p.subtotal += l.Gross
		p.promoOff += l.PromoDiscount
		p.manual += d
		base += l.Gross - l.PromoDiscount - d
	}
	if b := in.BillDiscount; b != nil && base > 0 {
		p.bill = b.Amount
		if b.PercentBps > 0 {
			p.bill = money.DivRound(base*int64(b.PercentBps), 10000)
		}
		if p.bill > base {
			return nil, apperr.Invalidf("billDiscount", "more than the bill")
		}
		var cum, done int64
		for i := range p.lines {
			l := &p.lines[i]
			cum += l.Gross - l.PromoDiscount - l.Discount
			share := money.DivRound(p.bill*cum, base) - done
			done += share
			l.BillDiscount = share
		}
		p.manual += p.bill
	}

	var total int64
	for i := range p.lines {
		l := &p.lines[i]
		r := tax.Compute(l.Gross-l.PromoDiscount-l.Discount-l.BillDiscount, l.rate, seller.PricesIncludeTax, p.inter)
		l.Taxable, l.Tax, l.Total, l.Components = r.Taxable, r.Tax, r.Total, r.Components
		p.tax += l.Tax
		total += l.Total
	}
	p.roundOff = business.RoundOff(total, seller.RoundTo)
	p.total = total + p.roundOff
	p.needsApproval = p.manual > 0 && p.manual*10000 > p.subtotal*int64(p.settings.DiscountApprovalBps)
	return p, nil
}

// Create records a sale. created is false when the till resent a sale that already exists.
func (s *Service) Create(ctx context.Context, userID, storeID string, in Input) (sale Sale, created bool, err error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return Sale{}, false, err
	}
	if err := in.validate(s.now(), true); err != nil {
		return Sale{}, false, err
	}
	if existing, err := s.get(ctx, in.ID); err == nil {
		if existing.StoreID != storeID {
			return Sale{}, false, &apperr.Conflict{Field: "id", Message: "this sale ID is used by another store"}
		}
		return existing, false, nil
	} else if !errors.Is(err, apperr.ErrNotFound) {
		return Sale{}, false, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		_, err := s.createTx(ctx, tx, userID, storeID, &in, 0, "")
		return err
	})
	if pk, ok := apperr.UniqueViolation(err); ok && pk == "retail_sales_pkey" {
		// The same sale arrived twice at once; the other request won.
		if existing, gerr := s.get(ctx, in.ID); gerr == nil && existing.StoreID == storeID {
			return existing, false, nil
		}
	}
	if err != nil {
		return Sale{}, false, saleConflict(err)
	}
	s.afterSale(ctx, userID, storeID, in.ID)
	sale, err = s.get(ctx, in.ID)
	return sale, true, err
}

// afterSale runs once a sale is committed: the automatic bill by WhatsApp/SMS (when the business sends every bill
// and the customer opted in) and the e-invoice (when the business registers them). Both call outside services;
// their failures don't undo the sale (a failed e-invoice is kept as "failed" and the till can retry it).
func (s *Service) afterSale(ctx context.Context, userID, storeID, saleID string) {
	sale, err := s.get(ctx, saleID)
	if err != nil {
		return
	}
	if sale.CustomerID != nil {
		if _, err := s.biz.SendReceipt(ctx, business.ReceiptMessage{StoreID: storeID, UserID: userID, CustomerID: *sale.CustomerID,
			RefModule: "retail", RefID: sale.ID, RefNo: sale.ReceiptNo, Total: sale.Total, Auto: true}); err != nil {
			slog.Warn("retail: automatic bill not sent", "sale", sale.ID, "err", err)
		}
	}
	s.registerEInvoice(ctx, userID, storeID, sale.businessID, sale.ID)
}

func (s *Service) registerEInvoice(ctx context.Context, userID, storeID, businessID, docID string) {
	doc, err := s.Document(ctx, businessID, docID)
	if err == nil {
		_, err = s.biz.RegisterEInvoice(ctx, storeID, userID, doc)
	}
	if err != nil {
		slog.Warn("retail: e-invoice not registered", "document", docID, "err", err)
	}
}

// saleConflict explains a duplicate sale ID or expired stock.
func saleConflict(err error) error {
	if pk, ok := apperr.UniqueViolation(err); ok && pk == "retail_sales_pkey" {
		return &apperr.Conflict{Field: "id", Message: "this sale ID is already used"}
	}
	var ex *stock.ErrExpired
	if errors.As(err, &ex) {
		return &apperr.Conflict{Field: "lines", Message: ex.Error() + " (write it off, or let the business allow selling it)"}
	}
	return err
}

// createTx stores a sale inside a transaction. credit is what an exchange's returned items are worth: up to the
// total, it pays as method "exchange". It returns the priced sale.
func (s *Service) createTx(ctx context.Context, tx pgx.Tx, userID, storeID string, in *Input, credit int64, exchangeOf string) (*priced, error) {
	number, err := stock.Next(ctx, tx, storeID, "sale")
	if err != nil {
		return nil, err
	}
	p, err := s.price(ctx, tx, storeID, in)
	if err != nil {
		return nil, err
	}
	var approver string
	if p.needsApproval {
		if approver, err = s.biz.Approve(ctx, userID, storeID, authz.CanApprove, in.ApprovalPin); err != nil {
			if errors.Is(err, apperr.ErrForbidden) {
				return nil, &apperr.Conflict{Field: "approvalPin", Message: "this discount needs a manager's PIN"}
			}
			return nil, err
		}
	}
	applied := min(credit, p.total)
	var paid, cash, account, points, voucher int64
	byMethod := map[string]int64{}
	var order []string
	for i, py := range in.Payments {
		paid += py.Amount
		switch py.Method {
		case "cash":
			cash += py.Amount
		case "account", "points":
			if p.customer == nil {
				return nil, apperr.Invalidf(fmt.Sprintf("payments[%d].method", i), "choose the customer first")
			}
			if py.Method == "account" {
				account += py.Amount
			} else {
				points += py.Amount
			}
		case "voucher":
			voucher += py.Amount
		}
		if _, ok := byMethod[py.Method]; !ok {
			order = append(order, py.Method)
		}
		byMethod[py.Method] += py.Amount
	}
	paid += applied
	if paid < p.total {
		return nil, apperr.Invalidf("payments", fmt.Sprintf("paid %d is less than the total %d", paid, p.total))
	}
	change := paid - p.total
	if change > cash {
		return nil, apperr.Invalidf("payments", "only cash can be overpaid (change is given in cash)")
	}
	receiptNo := fmt.Sprintf("%s-%06d", p.seller.StoreCode, number)
	var customerID *string
	customerName, customerPhone, customerTaxID := in.CustomerName, in.CustomerPhone, ""
	if c := p.customer; c != nil {
		customerID = &c.ID
		if customerName == "" {
			customerName = c.Name
		}
		if customerPhone == "" {
			customerPhone = c.Phone
		}
		customerTaxID = c.TaxID
	}
	si := sellerInfo(p.seller)
	_, err = tx.Exec(ctx, `INSERT INTO retail_sales (id, store_id, number, cashier_id, customer_name, customer_phone, note,
		subtotal, discount, tax, total, paid, change, occurred_at, customer_id, customer_tax_id, place_of_supply, inter_region,
		bill_discount, round_off, seller, approved_by, promo_discount, coupon_codes, exchange_of)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)`,
		in.ID, storeID, number, userID, customerName, customerPhone, in.Note,
		p.subtotal, p.promoOff+p.manual, p.tax, p.total, paid, change, *in.OccurredAt, customerID, customerTaxID, p.placeOfSupply,
		p.inter, p.bill, p.roundOff, si, nullable(approver), p.promoOff, in.CouponCodes, nullable(exchangeOf))
	if err != nil {
		return nil, err
	}
	for i := range p.lines {
		l := &p.lines[i]
		var packLabel string
		var packPrice int64
		if l.Pack != nil {
			packLabel, packPrice = l.Pack.Label, l.Pack.Price
		}
		if err := tx.QueryRow(ctx, `INSERT INTO retail_sale_lines (sale_id, position, product_id, name, sku, barcode, unit,
			quantity_milli, unit_price, discount, tax_rate_bps, tax, total, tax_rate_id, tax_rate_name, tax_code, taxable,
			tax_components, bill_discount, unit_cost, pack_label, pack_milli, pack_count, pack_price, mrp, attributes,
			promo_discount, promotions, gross)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24,
				$25, $26, $27, $28, $29) RETURNING id`,
			in.ID, i, l.ProductID, l.Name, l.SKU, l.Barcode, l.Unit, l.qtyMilli, l.UnitPrice, l.Discount, l.TaxRateBps, l.Tax, l.Total,
			l.TaxRateID, l.TaxRateName, l.TaxCode, l.Taxable, l.Components, l.BillDiscount, l.unitCost, packLabel, l.packMilli,
			l.packCount, packPrice, l.MRP, l.Attributes, l.PromoDiscount, l.Promotions, l.Gross).Scan(&l.ID); err != nil {
			return nil, err
		}
		allocs, err := stock.Apply(ctx, tx, stock.Move{StoreID: storeID, BusinessID: p.businessID, ProductID: l.ProductID,
			Change: -l.qtyMilli, Reason: "sale", SaleID: in.ID, UserID: userID, ExpiredPolicy: p.settings.ExpiredPolicy})
		if err != nil {
			return nil, err
		}
		for _, a := range allocs {
			if _, err := tx.Exec(ctx, `INSERT INTO retail_sale_line_batches (line_id, batch_id, quantity_milli) VALUES ($1, $2, $3)`,
				l.ID, a.BatchID, -a.Milli); err != nil {
				return nil, err
			}
		}
	}
	pos := 0
	use := business.VoucherUse{StoreID: storeID, UserID: userID, RefModule: "retail", RefID: in.ID, RefNo: receiptNo}
	pointsEntry := business.PointsEntry{StoreID: storeID, UserID: userID, RefModule: "retail", RefID: in.ID, RefNo: receiptNo}
	for i, py := range in.Payments {
		if _, err := tx.Exec(ctx, `INSERT INTO retail_sale_payments (sale_id, position, method, amount, reference, voucher_code, intent_id)
			VALUES ($1, $2, $3, $4, $5, $6, $7)`, in.ID, pos, py.Method, py.Amount, strings.TrimSpace(py.Reference), py.VoucherCode, py.IntentID); err != nil {
			return nil, err
		}
		pos++
		switch {
		case py.Method == "voucher":
			if _, err := s.biz.RedeemVoucher(ctx, tx, p.businessID, py.VoucherCode, py.Amount, use); err != nil {
				return nil, err
			}
		case py.Method == "points":
			if _, err := s.biz.RedeemPoints(ctx, tx, p.businessID, p.customer.ID, py.Amount, pointsEntry); err != nil {
				return nil, err
			}
		case py.IntentID != "":
			if err := s.biz.UsePaymentIntent(ctx, tx, storeID, py.IntentID, py.Method, py.Amount, "retail:"+in.ID); err != nil {
				return nil, fieldAt(err, fmt.Sprintf("payments[%d].intentId", i))
			}
		}
	}
	if applied > 0 {
		if _, err := tx.Exec(ctx, `INSERT INTO retail_sale_payments (sale_id, position, method, amount) VALUES ($1, $2, 'exchange', $3)`,
			in.ID, pos, applied); err != nil {
			return nil, err
		}
	}
	if account > 0 {
		if err := s.biz.ChargeCustomer(ctx, tx, p.businessID, p.customer.ID, business.Entry{StoreID: storeID, Amount: account,
			Method: "account", RefModule: "retail", RefID: in.ID, RefNo: receiptNo, UserID: userID}); err != nil {
			return nil, err
		}
	}
	// Points are earned on what was paid in money: not points, vouchers or returned items.
	if p.customer != nil {
		if spend := p.total - points - voucher - applied; spend > 0 {
			earned, err := s.biz.EarnPoints(ctx, tx, p.businessID, p.customer.ID, spend, pointsEntry)
			if err != nil {
				return nil, err
			}
			if earned != 0 {
				if _, err := tx.Exec(ctx, `UPDATE retail_sales SET points_earned = $2 WHERE id = $1`, in.ID, earned); err != nil {
					return nil, err
				}
			}
		}
	}
	// The shift sees the money: cash net of change.
	for _, m := range order {
		amt := byMethod[m]
		if m == "cash" {
			amt -= change
		}
		if err := s.biz.RecordPayment(ctx, tx, business.Payment{StoreID: storeID, UserID: userID, Kind: "sale", Method: m,
			Amount: amt, RefModule: "retail", RefID: in.ID, Note: receiptNo}); err != nil {
			return nil, err
		}
	}
	if p.needsApproval {
		if err := s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: p.businessID, StoreID: storeID, UserID: userID, ApprovedBy: approver,
			Action: "retail.discount", RefModule: "retail", RefID: in.ID, Amount: p.manual,
			Detail: fmt.Sprintf("%s: discount %d on %d", receiptNo, p.manual, p.subtotal)}); err != nil {
			return nil, err
		}
	}
	if in.HeldBillID != "" {
		if _, err := tx.Exec(ctx, `DELETE FROM retail_held_bills WHERE id = $1 AND store_id = $2`, in.HeldBillID, storeID); err != nil {
			return nil, err
		}
	}
	return p, nil
}

// fieldAt keeps a core error but names the input field it came from when it had none.
func fieldAt(err error, field string) error {
	var inv *apperr.Invalid
	if errors.As(err, &inv) && inv.Field == "" {
		return apperr.Invalidf(field, inv.Message)
	}
	return err
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// Quote prices a cart without selling it: what the till shows before payment (promotions, tax, round-off, and
// whether the discounts need a manager).
func (s *Service) Quote(ctx context.Context, userID, storeID string, in Input) (Sale, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return Sale{}, err
	}
	if in.ID == "" {
		in.ID = "00000000-0000-0000-0000-000000000000"
	}
	if err := in.validate(s.now(), false); err != nil {
		return Sale{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Sale{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	p, err := s.price(ctx, tx, storeID, &in)
	if err != nil {
		return Sale{}, err
	}
	si := sellerInfo(p.seller)
	sale := Sale{StoreID: storeID, Status: "quote", OccurredAt: *in.OccurredAt, CustomerName: in.CustomerName,
		PlaceOfSupply: p.placeOfSupply, InterRegion: p.inter, Seller: &si, Lines: p.lines, Subtotal: p.subtotal,
		PromoDiscount: p.promoOff, BillDiscount: p.bill, Discount: p.promoOff + p.manual, Tax: p.tax, RoundOff: p.roundOff,
		Total: p.total, Payments: []Payment{}, CouponCodes: in.CouponCodes, Refunds: []Refund{}, NeedsApproval: p.needsApproval}
	if c := p.customer; c != nil {
		sale.CustomerID, sale.CustomerTaxID = &c.ID, c.TaxID
		if sale.CustomerName == "" {
			sale.CustomerName = c.Name
		}
	}
	sale.TaxSummary = summary(sale.Lines)
	return sale, nil
}

func summary(lines []Line) []tax.Amount {
	out := []tax.Amount{}
	for _, l := range lines {
		out = tax.Add(out, l.Components)
	}
	return out
}

// Get returns one sale of a store.
func (s *Service) Get(ctx context.Context, userID, storeID, id string) (Sale, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return Sale{}, err
	}
	if !apperr.IsUUID(id) {
		return Sale{}, apperr.ErrNotFound
	}
	sale, err := s.get(ctx, strings.ToLower(id))
	if err == nil && sale.StoreID != storeID {
		return Sale{}, apperr.ErrNotFound
	}
	return sale, err
}

const saleSelect = `SELECT s.id, s.store_id, s.number, st.code, s.occurred_at, s.created_at, s.cashier_id, u.name, u.email,
	s.customer_name, s.customer_phone, s.note, s.subtotal, s.discount, s.tax, s.total, s.paid, s.change, s.refunded,
	s.customer_id, s.customer_tax_id, s.place_of_supply, s.inter_region, s.seller, s.bill_discount, s.promo_discount, s.round_off,
	s.coupon_codes, s.approved_by, s.exchange_of, s.points_earned, st.business_id
	FROM retail_sales s JOIN stores st ON st.id = s.store_id JOIN users u ON u.id = s.cashier_id`

func scanSale(row pgx.Row) (Sale, error) {
	var x Sale
	var code, email, businessID string
	err := row.Scan(&x.ID, &x.StoreID, &x.Number, &code, &x.OccurredAt, &x.CreatedAt, &x.CashierID, &x.CashierName, &email,
		&x.CustomerName, &x.CustomerPhone, &x.Note, &x.Subtotal, &x.Discount, &x.Tax, &x.Total, &x.Paid, &x.Change, &x.Refunded,
		&x.CustomerID, &x.CustomerTaxID, &x.PlaceOfSupply, &x.InterRegion, &x.Seller, &x.BillDiscount, &x.PromoDiscount, &x.RoundOff,
		&x.CouponCodes, &x.ApprovedBy, &x.ExchangeOf, &x.PointsEarned, &businessID)
	x.businessID = businessID
	if x.CashierName == "" {
		x.CashierName = email
	}
	x.ReceiptNo = fmt.Sprintf("%s-%06d", code, x.Number)
	x.Status = status(x.Total, x.Refunded)
	return x, err
}

func (s *Service) get(ctx context.Context, id string) (Sale, error) {
	sale, err := scanSale(s.pool.QueryRow(ctx, saleSelect+` WHERE s.id = $1`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return sale, apperr.ErrNotFound
	}
	if err != nil {
		return sale, err
	}
	list := []Sale{sale}
	if err := s.loadDetails(ctx, list); err != nil {
		return sale, err
	}
	sale = list[0]
	sale.EInvoice, err = s.biz.EInvoiceFor(ctx, s.pool, sale.businessID, "retail", sale.ID)
	return sale, err
}

const lineCols = `id, product_id, name, sku, barcode, unit, quantity_milli, unit_price, discount, tax_rate_bps, tax, total,
	refunded_quantity_milli, tax_rate_id, tax_rate_name, tax_code, taxable, tax_components, bill_discount, unit_cost,
	pack_label, pack_milli, pack_count, pack_price, mrp, attributes, promo_discount, promotions, gross`

func scanLine(row pgx.Row, extra ...any) (Line, error) {
	var l Line
	var packLabel string
	var packPrice int64
	err := row.Scan(append(extra, &l.ID, &l.ProductID, &l.Name, &l.SKU, &l.Barcode, &l.Unit, &l.qtyMilli, &l.UnitPrice, &l.Discount,
		&l.TaxRateBps, &l.Tax, &l.Total, &l.refundedMilli, &l.TaxRateID, &l.TaxRateName, &l.TaxCode, &l.Taxable, &l.Components,
		&l.BillDiscount, &l.unitCost, &packLabel, &l.packMilli, &l.packCount, &packPrice, &l.MRP, &l.Attributes, &l.PromoDiscount,
		&l.Promotions, &l.Gross)...)
	l.Quantity, l.RefundedQuantity = qty.FromMilli(l.qtyMilli), qty.FromMilli(l.refundedMilli)
	if l.packMilli > 0 {
		l.Pack = &LinePack{Label: packLabel, Size: qty.FromMilli(l.packMilli), Count: qty.FromMilli(l.packCount), Price: packPrice}
	}
	return l, err
}

// loadDetails fills lines, payments and refunds for a page of sales.
func (s *Service) loadDetails(ctx context.Context, list []Sale) error {
	if len(list) == 0 {
		return nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID] = i
		ids[i] = list[i].ID
		list[i].Lines, list[i].Payments, list[i].Refunds = []Line{}, []Payment{}, []Refund{}
	}
	rows, err := s.pool.Query(ctx, `SELECT sale_id, `+lineCols+` FROM retail_sale_lines WHERE sale_id = ANY($1::uuid[]) ORDER BY sale_id, position`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var sid string
		l, err := scanLine(rows, &sid)
		if err != nil {
			rows.Close()
			return err
		}
		list[idx[sid]].Lines = append(list[idx[sid]].Lines, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for i := range list {
		list[i].TaxSummary = summary(list[i].Lines)
	}
	rows, err = s.pool.Query(ctx, `SELECT sale_id, method, amount, reference, voucher_code, intent_id FROM retail_sale_payments WHERE sale_id = ANY($1::uuid[])
		ORDER BY sale_id, position`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var sid string
		var p Payment
		if err := rows.Scan(&sid, &p.Method, &p.Amount, &p.Reference, &p.VoucherCode, &p.IntentID); err != nil {
			rows.Close()
			return err
		}
		list[idx[sid]].Payments = append(list[idx[sid]].Payments, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = s.pool.Query(ctx, refundSelect+` WHERE r.sale_id = ANY($1::uuid[]) GROUP BY r.id, st.code ORDER BY r.created_at`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		r, err := scanRefund(rows)
		if err != nil {
			return err
		}
		list[idx[r.SaleID]].Refunds = append(list[idx[r.SaleID]].Refunds, r)
	}
	return rows.Err()
}

type ListQuery struct {
	From, To *time.Time
	// Dates (YYYY-MM-DD) in the store's time zone, both inclusive; used when From/To are nil.
	FromDate, ToDate string
	Q                string
	CustomerID       string
	Limit, Offset    int
}

// List returns a store's sales, newest first. Cashiers see all sales of their store (for reprints and lookups).
func (s *Service) List(ctx context.Context, userID, storeID string, q ListQuery) ([]Sale, int, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return nil, 0, err
	}
	if q.FromDate != "" || q.ToDate != "" {
		tz, err := s.storeTZ(ctx, storeID)
		if err != nil {
			return nil, 0, err
		}
		if q.From == nil && q.FromDate != "" {
			t, _ := time.ParseInLocation("2006-01-02", q.FromDate, tz)
			q.From = &t
		}
		if q.To == nil && q.ToDate != "" {
			t, _ := time.ParseInLocation("2006-01-02", q.ToDate, tz)
			t = t.AddDate(0, 0, 1) // inclusive: up to the end of that day
			q.To = &t
		}
	}
	args := []any{storeID}
	where := ` WHERE s.store_id = $1`
	if q.From != nil {
		args = append(args, *q.From)
		where += fmt.Sprintf(` AND s.occurred_at >= $%d`, len(args))
	}
	if q.To != nil {
		args = append(args, *q.To)
		where += fmt.Sprintf(` AND s.occurred_at < $%d`, len(args))
	}
	if q.CustomerID != "" && apperr.IsUUID(q.CustomerID) {
		args = append(args, q.CustomerID)
		where += fmt.Sprintf(` AND s.customer_id = $%d`, len(args))
	}
	if t := strings.TrimSpace(q.Q); t != "" {
		args = append(args, "%"+strings.ToLower(t)+"%")
		n := len(args)
		where += fmt.Sprintf(` AND (lower(st.code || '-' || lpad(s.number::text, 6, '0')) LIKE $%d OR lower(s.customer_name) LIKE $%d
			OR s.customer_phone LIKE $%d)`, n, n, n)
	}
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM retail_sales s JOIN stores st ON st.id = s.store_id`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	args = append(args, q.Limit, q.Offset)
	rows, err := s.pool.Query(ctx, saleSelect+where+fmt.Sprintf(` ORDER BY s.occurred_at DESC, s.number DESC LIMIT $%d OFFSET $%d`,
		len(args)-1, len(args)), args...)
	if err != nil {
		return nil, 0, err
	}
	out := []Sale{}
	for rows.Next() {
		sale, err := scanSale(rows)
		if err != nil {
			rows.Close()
			return nil, 0, err
		}
		out = append(out, sale)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	return out, total, s.loadDetails(ctx, out)
}

func (s *Service) storeTZ(ctx context.Context, storeID string) (*time.Location, error) {
	var name string
	if err := s.pool.QueryRow(ctx, `SELECT timezone FROM stores WHERE id = $1`, storeID).Scan(&name); err != nil {
		return nil, err
	}
	tz, err := time.LoadLocation(name)
	if err != nil {
		return time.UTC, nil
	}
	return tz, nil
}
