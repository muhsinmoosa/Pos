package payments

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"sync"
	"time"
)

// QR is a payment provider that makes a UPI QR code for one bill and says when it was paid, so the cashier doesn't
// have to trust the customer's phone screen. Statuses are the Terminal ones.
type QR interface {
	// Fields are the business's account at the provider (account fields only; saved sealed like a terminal's).
	Fields() []Field
	// Create makes a single-use QR code for the charge that stops taking money at closeBy. payee is the name the
	// payer sees, note what the payment is for.
	Create(ctx context.Context, a Account, c Charge, payee, note string, closeBy time.Time) (QRCode, error)
	// Status returns Pending, Succeeded, Failed (expired unpaid) or Cancelled and a message for the cashier. An error
	// means "ask again".
	Status(ctx context.Context, a Account, c Charge, ref string) (status, message string, err error)
	// Close stops the code taking money. ErrQRPaid (or any error, followed by a Succeeded status) when it was paid
	// before it could be closed.
	Close(ctx context.Context, a Account, c Charge, ref string) error
}

// QRCode is a provider's QR code for one charge.
type QRCode struct {
	Ref   string // the provider's ID of the code
	Image string // the picture the till shows, as a data: URI (kept out of the database)
	URL   string // the provider's own link to the picture, if any (saved with the payment, for support)
}

// ErrQRPaid: the code can't be closed because the customer has already paid.
var ErrQRPaid = errors.New("this QR code was already paid")

// SandboxQR is a QR provider for development and tests: a code is paid on the first status check, except amounts
// ending in .13 (expires unpaid), .42 (stays pending) and .77 (stays pending, and turns out paid when closed).
// Its picture looks like a QR code but can't be scanned.
type SandboxQR struct {
	mu    sync.Mutex
	codes map[string]*sandboxCode
}

type sandboxCode struct {
	amount       int64
	closed, paid bool
}

func (s *SandboxQR) Fields() []Field { return nil }

func (s *SandboxQR) Create(_ context.Context, _ Account, c Charge, _, _ string, closeBy time.Time) (QRCode, error) {
	if c.Amount <= 0 {
		return QRCode{}, fmt.Errorf("amount must be positive")
	}
	if !closeBy.After(time.Now()) {
		return QRCode{}, fmt.Errorf("the code must close in the future")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.codes == nil {
		s.codes = map[string]*sandboxCode{}
	}
	ref := "sbxqr_" + c.ID
	s.codes[ref] = &sandboxCode{amount: c.Amount}
	return QRCode{Ref: ref, Image: sandboxImage(ref)}, nil
}

func (s *SandboxQR) Status(_ context.Context, _ Account, _ Charge, ref string) (string, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.codes[ref]
	switch {
	case !ok:
		return "", "", fmt.Errorf("unknown QR code %s", ref)
	case c.paid:
		return Succeeded, "Paid (sandbox)", nil
	case c.closed:
		return Cancelled, "Closed (sandbox)", nil
	}
	switch c.amount % 100 {
	case 13:
		return Failed, "The QR code expired before it was paid (sandbox)", nil
	case 42, 77:
		return Pending, "Waiting for the customer (sandbox)", nil
	}
	c.paid = true
	return Succeeded, "Paid (sandbox)", nil
}

func (s *SandboxQR) Close(_ context.Context, _ Account, _ Charge, ref string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.codes[ref]
	if !ok {
		return fmt.Errorf("unknown QR code %s", ref)
	}
	if c.amount%100 == 77 {
		c.paid = true
	}
	if c.paid {
		return ErrQRPaid
	}
	c.closed = true
	return nil
}

// sandboxImage draws a QR-looking square from the reference (three finder corners, the rest from its hash).
func sandboxImage(ref string) string {
	const n, scale, quiet = 25, 6, 2
	img := image.NewGray(image.Rect(0, 0, (n+2*quiet)*scale, (n+2*quiet)*scale))
	for i := range img.Pix {
		img.Pix[i] = 0xff
	}
	finder := func(x, y int) (dark, in bool) {
		for _, o := range [][2]int{{0, 0}, {n - 7, 0}, {0, n - 7}} {
			dx, dy := x-o[0], y-o[1]
			if dx >= 0 && dx < 7 && dy >= 0 && dy < 7 {
				edge := dx == 0 || dx == 6 || dy == 0 || dy == 6
				core := dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4
				return edge || core, true
			}
		}
		return false, false
	}
	var bits []byte
	for i := 0; len(bits) < n*n/8+1; i++ {
		h := sha256.Sum256([]byte(fmt.Sprintf("%s/%d", ref, i)))
		bits = append(bits, h[:]...)
	}
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			dark, in := finder(x, y)
			if !in {
				dark = bits[(y*n+x)/8]>>(uint(y*n+x)%8)&1 == 1
			}
			if !dark {
				continue
			}
			for py := 0; py < scale; py++ {
				for px := 0; px < scale; px++ {
					img.SetGray((x+quiet)*scale+px, (y+quiet)*scale+py, color.Gray{})
				}
			}
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}
