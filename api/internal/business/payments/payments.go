// Package payments takes money that needs a device or the customer's phone: a dynamic UPI QR code (the amount is
// in the code, the customer scans and pays) and card terminals (Pine Labs, Razorpay POS…) behind the Terminal
// interface. Sandbox is a terminal for development and tests.
package payments

import (
	"context"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"sync"

	"github.com/muhsinmoosa/pos/api/internal/business/minor"
)

var vpaRe = regexp.MustCompile(`^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,64}$`)

// ValidVPA: a UPI ID such as kochimart@okaxis.
func ValidVPA(v string) bool { return vpaRe.MatchString(v) }

// UPILink is the upi://pay deep link of a dynamic QR (NPCI's UPI linking spec): payee address and name, the exact
// amount, currency, a note and our reference (tr), which the payer's app shows and the bank statement carries.
func UPILink(vpa, payee string, amount int64, currency, note, ref string) string {
	q := []string{
		"pa=" + url.QueryEscape(vpa),
		"pn=" + strings.ReplaceAll(url.QueryEscape(payee), "+", "%20"),
		"am=" + minor.Format(amount, currency),
		"cu=" + currency,
	}
	if note != "" {
		q = append(q, "tn="+strings.ReplaceAll(url.QueryEscape(note), "+", "%20"))
	}
	if ref != "" {
		q = append(q, "tr="+url.QueryEscape(ref))
	}
	return "upi://pay?" + strings.Join(q, "&")
}

// Charge is a card payment to run on a terminal.
type Charge struct {
	ID       string // our payment intent ID
	Amount   int64  // minor units
	Currency string
	Ref      string // bill number shown on the terminal
}

// Terminal statuses. A charge that timed out on the device is Failed with a message saying so.
const (
	Pending   = "pending"
	Succeeded = "succeeded"
	Failed    = "failed"
	Cancelled = "cancelled"
)

// Field is a setting a terminal provider needs. Account fields (Device false) are the business's credentials at the
// provider, saved sealed and never sent back; device fields identify one machine and are saved with it.
type Field struct {
	Name   string `json:"name"`
	Label  string `json:"label"`
	Secret bool   `json:"secret"`
	Device bool   `json:"device"`
}

// Account is what a terminal call needs: the business's credentials and the device's fields.
type Account struct {
	Creds  map[string]string
	Device map[string]string
}

// Terminal pushes a charge to a card machine and reports how it went. Real providers (Pine Labs Plutus Cloud,
// Razorpay POS / Ezetap) push the amount to the device over their cloud API and are polled for the result.
type Terminal interface {
	Fields() []Field
	Start(ctx context.Context, a Account, c Charge) (providerRef string, err error)
	// Status returns Pending, Succeeded, Failed or Cancelled and a message for the cashier. An error means "ask again".
	Status(ctx context.Context, a Account, c Charge, providerRef string) (status, message string, err error)
	Cancel(ctx context.Context, a Account, c Charge, providerRef string) error
}

// Sandbox approves every charge on the first status check, except amounts ending in .13 (declined) and .42
// (still pending), so tills can be tested end to end.
type Sandbox struct {
	mu      sync.Mutex
	charges map[string]Charge
}

func (s *Sandbox) Fields() []Field { return nil }

func (s *Sandbox) Start(_ context.Context, _ Account, c Charge) (string, error) {
	if c.Amount <= 0 {
		return "", fmt.Errorf("amount must be positive")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.charges == nil {
		s.charges = map[string]Charge{}
	}
	ref := "sbx_" + c.ID
	s.charges[ref] = c
	return ref, nil
}

func (s *Sandbox) Status(_ context.Context, _ Account, _ Charge, ref string) (string, string, error) {
	s.mu.Lock()
	c, ok := s.charges[ref]
	s.mu.Unlock()
	if !ok {
		return "", "", fmt.Errorf("unknown charge %s", ref)
	}
	switch c.Amount % 100 {
	case 13:
		return Failed, "Card declined (sandbox)", nil
	case 42:
		return Pending, "Waiting for the card (sandbox)", nil
	}
	return Succeeded, "Approved (sandbox)", nil
}

func (s *Sandbox) Cancel(_ context.Context, _ Account, _ Charge, ref string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.charges, ref)
	return nil
}
