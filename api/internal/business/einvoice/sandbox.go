package einvoice

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// Sandbox stands in for a GSP: it checks what the IRP checks most often (GSTINs, B2B, lines) and answers with the
// real IRN formula, a made-up acknowledgement and an unsigned QR token. Nothing leaves the server.
type Sandbox struct {
	Now func() time.Time
}

func (s Sandbox) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

var ErrRejected = errors.New("rejected by the e-invoice portal")

func check(r Request) error {
	switch {
	case len(r.Seller.TaxID) != 15:
		return fmt.Errorf("%w: the seller has no GSTIN", ErrRejected)
	case len(r.Buyer.TaxID) != 15:
		return fmt.Errorf("%w: e-invoices are for buyers with a GSTIN (B2B)", ErrRejected)
	case len(r.Doc.Lines) == 0:
		return fmt.Errorf("%w: the document has no lines", ErrRejected)
	}
	return nil
}

func (s Sandbox) Generate(_ context.Context, r Request) (Result, error) {
	if err := check(r); err != nil {
		return Result{}, err
	}
	at := s.now()
	irn := IRN(r.Seller.TaxID, r.Doc)
	return Result{IRN: irn, AckNo: fmt.Sprintf("1%014d", at.UnixNano()%1e14), AckDate: at,
		SignedQR: unsignedJWT(map[string]any{"data": qrData(r, irn, at), "iss": "NIC Sandbox"})}, nil
}

func (s Sandbox) Cancel(_ context.Context, _ Request, irn, reason string) error {
	if irn == "" || reason == "" {
		return fmt.Errorf("%w: IRN and reason are needed", ErrRejected)
	}
	return nil
}

func (s Sandbox) EWayBill(_ context.Context, _ Request, irn string, in EWayInput) (EWayResult, error) {
	if irn == "" {
		return EWayResult{}, fmt.Errorf("%w: generate the IRN first", ErrRejected)
	}
	if in.DistanceKm <= 0 || in.DistanceKm > 4000 {
		return EWayResult{}, fmt.Errorf("%w: distance must be 1 to 4000 km", ErrRejected)
	}
	at := s.now()
	days := (in.DistanceKm + 199) / 200 // one day per 200 km by road
	return EWayResult{No: fmt.Sprintf("%012d", at.UnixNano()%1e12), Date: at, ValidUntil: at.Add(time.Duration(days) * 24 * time.Hour)}, nil
}
