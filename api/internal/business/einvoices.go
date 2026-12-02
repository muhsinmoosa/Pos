package business

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business/einvoice"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// E-invoices: one per module document, made when the business has e-invoicing on and its country has a scheme
// (einvoice.KindFor). India: B2B invoices and credit notes get an IRN and signed QR from the GSP. Saudi Arabia:
// every invoice gets the ZATCA QR, made here. Modules call RegisterEInvoice after the sale commits and print
// SignedQR (as a QR code) and IRN on the invoice.

type EInvoice struct {
	ID             int64      `json:"id"`
	StoreID        *string    `json:"storeId"`
	Module         string     `json:"module"`
	DocumentID     string     `json:"documentId"`
	DocumentNo     string     `json:"documentNo"`
	Kind           string     `json:"kind"` // in_irn, sa_zatca
	Provider       string     `json:"provider"`
	Status         string     `json:"status"` // generated, cancelled, failed
	IRN            string     `json:"irn"`
	AckNo          string     `json:"ackNo"`
	AckDate        *time.Time `json:"ackDate"`
	SignedQR       string     `json:"signedQr"` // print this as a QR code
	EWayBillNo     string     `json:"ewayBillNo"`
	EWayBillDate   *time.Time `json:"ewayBillDate"`
	EWayValidUntil *time.Time `json:"ewayValidUntil"`
	Error          string     `json:"error"`
	CreatedAt      time.Time  `json:"createdAt"`
}

const einvoiceCols = `id, store_id, module, document_id, document_no, kind, provider, status, irn, ack_no, ack_date, signed_qr,
	eway_bill_no, eway_bill_date, eway_valid_until, error, created_at`

func scanEInvoice(row pgx.Row) (EInvoice, error) {
	var e EInvoice
	err := row.Scan(&e.ID, &e.StoreID, &e.Module, &e.DocumentID, &e.DocumentNo, &e.Kind, &e.Provider, &e.Status, &e.IRN, &e.AckNo,
		&e.AckDate, &e.SignedQR, &e.EWayBillNo, &e.EWayBillDate, &e.EWayValidUntil, &e.Error, &e.CreatedAt)
	return e, err
}

// EInvoiceFor returns a document's e-invoice (nil when it has none), e.g. to reprint the QR.
func (s *Service) EInvoiceFor(ctx context.Context, q module.Querier, businessID, mod, documentID string) (*EInvoice, error) {
	e, err := scanEInvoice(q.QueryRow(ctx, `SELECT `+einvoiceCols+` FROM einvoices WHERE business_id = $1 AND module = $2 AND document_id = $3`,
		businessID, mod, documentID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &e, err
}

func (s *Service) einvoiceRequest(ctx context.Context, seller Seller, g GrowthSettings, doc module.Document) (einvoice.Request, error) {
	r := einvoice.Request{Currency: seller.Currency, Doc: doc, UserName: g.EInvoice.UserName,
		Seller: einvoice.Party{Name: seller.Name, LegalName: seller.LegalName, TaxID: seller.TaxID, Region: seller.Region, Address: seller.Address},
		Buyer:  einvoice.Party{Name: doc.CustomerName, TaxID: doc.CustomerTaxID, Region: doc.PlaceOfSupply}}
	if doc.CustomerID != "" {
		if c, err := s.customer(ctx, s.pool, seller.ID, doc.CustomerID); err == nil {
			r.Buyer.Name, r.Buyer.Address = c.Name, c.Address
			if c.Region != "" {
				r.Buyer.Region = c.Region
			}
		}
	}
	return r, nil
}

// RegisterEInvoice makes the e-invoice of a module's document (call it after the sale or refund has committed:
// it may call the GSP). It returns nil when none is needed: e-invoicing off, no scheme for the country, or (India)
// a B2C document. Calling it again returns the saved one; a failed attempt is retried. A provider's refusal is
// saved as status "failed" with the reason and is not an error.
func (s *Service) RegisterEInvoice(ctx context.Context, storeID, userID string, doc module.Document) (*EInvoice, error) {
	seller, err := s.Seller(ctx, s.pool, storeID)
	if err != nil {
		return nil, err
	}
	g, err := s.growth(ctx, s.pool, seller.ID)
	if err != nil {
		return nil, err
	}
	kind := einvoice.KindFor(seller.Country)
	if !g.EInvoice.Enabled || kind == "" || (kind == einvoice.KindIndiaIRN && doc.CustomerTaxID == "") {
		return nil, nil
	}
	if old, err := s.EInvoiceFor(ctx, s.pool, seller.ID, doc.Module, doc.ID); err != nil || (old != nil && old.Status != "failed") {
		return old, err
	}
	rec := EInvoice{Kind: kind, Status: "generated"}
	switch kind {
	case einvoice.KindZatcaQR:
		var vat int64
		for _, l := range doc.Lines {
			vat += l.Tax
		}
		name := seller.LegalName
		if name == "" {
			name = seller.Name
		}
		rec.SignedQR = einvoice.ZatcaQR(name, seller.TaxID, doc.Date, doc.Total, vat, seller.Currency)
	case einvoice.KindIndiaIRN:
		rec.Provider = g.EInvoice.Provider
		p := s.integ.EInvoice[rec.Provider]
		if p == nil {
			return nil, apperr.Invalidf("provider", "choose an e-invoice provider in settings")
		}
		req, err := s.einvoiceRequest(ctx, seller, g, doc)
		if err != nil {
			return nil, err
		}
		callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		res, err := p.Generate(callCtx, req)
		cancel()
		if err != nil {
			rec.Status, rec.Error = "failed", truncateText(err.Error(), 500)
		} else {
			rec.IRN, rec.AckNo, rec.SignedQR = res.IRN, res.AckNo, res.SignedQR
			rec.AckDate = &res.AckDate
		}
	}
	e, err := scanEInvoice(s.pool.QueryRow(ctx, `INSERT INTO einvoices (business_id, store_id, module, document_id, document_no, kind, provider,
		status, irn, ack_no, ack_date, signed_qr, error, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
		ON CONFLICT (business_id, module, document_id) DO UPDATE SET status = EXCLUDED.status, irn = EXCLUDED.irn, ack_no = EXCLUDED.ack_no,
			ack_date = EXCLUDED.ack_date, signed_qr = EXCLUDED.signed_qr, error = EXCLUDED.error, provider = EXCLUDED.provider, updated_at = now()
			WHERE einvoices.status = 'failed'
		RETURNING `+einvoiceCols, seller.ID, storeID, doc.Module, doc.ID, doc.No, kind, rec.Provider, rec.Status, rec.IRN, rec.AckNo,
		rec.AckDate, rec.SignedQR, rec.Error, nullable(userID)))
	if errors.Is(err, pgx.ErrNoRows) { // someone else made it meanwhile
		return s.EInvoiceFor(ctx, s.pool, seller.ID, doc.Module, doc.ID)
	}
	return &e, err
}

// findDocument asks the module for one document: by ID if it implements module.DocumentFinder, else among its
// documents of the given day (or the last 30 days).
func (s *Service) findDocument(ctx context.Context, businessID, storeID, mod, id string, day time.Time) (module.Document, error) {
	m, ok := s.reg.Get(mod)
	if !ok {
		return module.Document{}, apperr.Invalidf("module", "unknown module")
	}
	if f, ok := m.(module.DocumentFinder); ok {
		d, err := f.Document(ctx, s.pool, businessID, id)
		if err != nil || d.StoreID != storeID {
			return module.Document{}, apperr.ErrNotFound
		}
		return d, nil
	}
	r, ok := m.(module.Reporter)
	if !ok {
		return module.Document{}, apperr.Invalidf("module", "this module has no documents")
	}
	from, to := time.Now().AddDate(0, 0, -30), time.Now().Add(time.Minute)
	if !day.IsZero() {
		from, to = day.Add(-24*time.Hour), day.Add(48*time.Hour)
	}
	docs, err := r.Documents(ctx, s.pool, module.ReportFilter{BusinessID: businessID, StoreIDs: []string{storeID}, From: from, To: to})
	if err != nil {
		return module.Document{}, err
	}
	for _, d := range docs {
		if d.ID == id {
			return d, nil
		}
	}
	return module.Document{}, apperr.ErrNotFound
}

type EInvoiceInput struct {
	Module     string `json:"module"`
	DocumentID string `json:"documentId"`
	Date       string `json:"date"` // YYYY-MM-DD of the document, helps modules without a DocumentFinder
}

// CreateEInvoice is the till's "Generate e-invoice" for a document (anyone serving at the store).
func (s *Service) CreateEInvoice(ctx context.Context, userID, storeID string, in EInvoiceInput) (*EInvoice, error) {
	if err := s.RequireStore(ctx, userID, authz.CanServe, storeID); err != nil {
		return nil, err
	}
	bid, err := s.StoreBusiness(ctx, storeID)
	if err != nil {
		return nil, err
	}
	var day time.Time
	if in.Date != "" {
		if day, err = time.Parse("2006-01-02", in.Date); err != nil {
			return nil, apperr.Invalidf("date", "YYYY-MM-DD")
		}
	}
	doc, err := s.findDocument(ctx, bid, storeID, in.Module, in.DocumentID, day)
	if err != nil {
		return nil, err
	}
	e, err := s.RegisterEInvoice(ctx, storeID, userID, doc)
	if err == nil && e == nil {
		return nil, apperr.Invalidf("documentId", "this document needs no e-invoice (e-invoicing off, or not B2B)")
	}
	return e, err
}

// EInvoices lists a business's e-invoices, newest first (optionally of one document).
func (s *Service) EInvoices(ctx context.Context, userID, businessID, mod, documentID, status string, limit, offset int) ([]EInvoice, error) {
	if err := s.canSee(ctx, userID, businessID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+einvoiceCols+` FROM einvoices WHERE business_id = $1 AND ($2 = '' OR module = $2)
		AND ($3 = '' OR document_id = $3) AND ($4 = '' OR status = $4) ORDER BY id DESC LIMIT $5 OFFSET $6`,
		businessID, mod, documentID, status, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []EInvoice{}
	for rows.Next() {
		e, err := scanEInvoice(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Service) einvoiceByID(ctx context.Context, businessID string, id int64) (EInvoice, Seller, einvoice.Provider, einvoice.Request, error) {
	e, err := scanEInvoice(s.pool.QueryRow(ctx, `SELECT `+einvoiceCols+` FROM einvoices WHERE business_id = $1 AND id = $2`, businessID, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return e, Seller{}, nil, einvoice.Request{}, apperr.ErrNotFound
	}
	if err != nil {
		return e, Seller{}, nil, einvoice.Request{}, err
	}
	if e.Kind != einvoice.KindIndiaIRN || e.Status != "generated" || e.StoreID == nil {
		return e, Seller{}, nil, einvoice.Request{}, &apperr.Conflict{Field: "status", Message: "only a generated IRN can do this"}
	}
	seller, err := s.Seller(ctx, s.pool, *e.StoreID)
	if err != nil {
		return e, seller, nil, einvoice.Request{}, err
	}
	g, err := s.growth(ctx, s.pool, businessID)
	if err != nil {
		return e, seller, nil, einvoice.Request{}, err
	}
	p := s.integ.EInvoice[e.Provider]
	if p == nil {
		return e, seller, nil, einvoice.Request{}, apperr.Invalidf("provider", "the provider of this e-invoice is not available")
	}
	doc, err := s.findDocument(ctx, businessID, *e.StoreID, e.Module, e.DocumentID, e.CreatedAt)
	if err != nil {
		doc = module.Document{ID: e.DocumentID, No: e.DocumentNo, Module: e.Module}
	}
	req, err := s.einvoiceRequest(ctx, seller, g, doc)
	return e, seller, p, req, err
}

// CancelEInvoice cancels an IRN (the IRP allows it within 24 hours); owners/admins, audited.
func (s *Service) CancelEInvoice(ctx context.Context, userID, businessID string, id int64, reason string) (EInvoice, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageBusiness, businessID); err != nil {
		return EInvoice{}, err
	}
	if reason == "" {
		return EInvoice{}, apperr.Invalidf("reason", "say why")
	}
	e, _, p, req, err := s.einvoiceByID(ctx, businessID, id)
	if err != nil {
		return e, err
	}
	if err := p.Cancel(ctx, req, e.IRN, reason); err != nil {
		return e, &apperr.Conflict{Field: "irn", Message: err.Error()}
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE einvoices SET status = 'cancelled', updated_at = now() WHERE id = $1`, id); err != nil {
			return err
		}
		return s.Audit(ctx, tx, AuditEntry{BusinessID: businessID, StoreID: *e.StoreID, UserID: userID, Action: "einvoice.cancel",
			RefModule: e.Module, RefID: e.DocumentID, Detail: reason})
	})
	e.Status = "cancelled"
	return e, err
}

// EWayBill makes the e-way bill of an IRN (goods moving over ₹50,000 in India).
func (s *Service) EWayBill(ctx context.Context, userID, businessID string, id int64, in einvoice.EWayInput) (EInvoice, error) {
	if err := s.canSee(ctx, userID, businessID); err != nil {
		return EInvoice{}, err
	}
	e, _, p, req, err := s.einvoiceByID(ctx, businessID, id)
	if err != nil {
		return e, err
	}
	if err := s.RequireStore(ctx, userID, authz.CanServe, *e.StoreID); err != nil {
		return e, err
	}
	if e.EWayBillNo != "" {
		return e, nil
	}
	res, err := p.EWayBill(ctx, req, e.IRN, in)
	if err != nil {
		return e, apperr.Invalidf("ewayBill", err.Error())
	}
	return scanEInvoice(s.pool.QueryRow(ctx, `UPDATE einvoices SET eway_bill_no = $2, eway_bill_date = $3, eway_valid_until = $4, updated_at = now()
		WHERE id = $1 RETURNING `+einvoiceCols, id, res.No, res.Date, res.ValidUntil))
}
