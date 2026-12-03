package payments

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// RazorpayQR makes UPI QR codes with Razorpay's QR Codes API: one single-use, fixed-amount code per bill, which
// Razorpay closes when it is paid or when its time is up. The till polls the code.
//
// Checked against https://razorpay.com/docs/api/qr-codes/ and its create, fetch-with-id and close pages (read Dec
// 2026): basic auth key_id:key_secret on https://api.razorpay.com; POST /v1/payments/qr_codes with type "upi_qr",
// name, usage "single_use" (which needs fixed_amount true), payment_amount in paise, description, close_by (Unix
// seconds, single-use codes only), notes; the reply's id, image_url, status ("active" | "closed"),
// payments_amount_received, payments_count_received, close_reason ("paid" | "on_demand" | null);
// GET /v1/payments/qr_codes/:id; POST /v1/payments/qr_codes/:id/close; errors as {"error": {code, description}}.
// UPI QR codes are an on-demand feature Razorpay turns on per account.
//
// NOT verified (the docs don't say, or disagree; try on a Razorpay test account before going live):
//   - What image_url serves. The docs call it a short link (https://rzp.io/i/…) that downloads the code. We fetch it
//     on the server and hand the till the picture, so the apps never load anything from Razorpay; if the link turns
//     out to be a web page and not a picture, Create fails with a message saying so.
//   - The earliest close_by: the create page says at least 2 minutes ahead (and at most 2 hours), the fetch and
//     close pages say at least 15 minutes. Callers should ask for more than 15 minutes.
//   - How an expired code reads: we take "closed" with nothing received and a close_reason other than "on_demand"
//     as expired.
//   - What closing an already closed (paid) code answers; Close reads the status again when the call is refused.
//   - That only INR is taken (the docs show rupees only and no currency field).
type RazorpayQR struct {
	BaseURL string // https://api.razorpay.com
	HTTP    *http.Client
}

func (RazorpayQR) Fields() []Field {
	return []Field{
		{Name: "keyId", Label: "Key ID"},
		{Name: "keySecret", Label: "Key secret", Secret: true},
	}
}

type rzpQR struct {
	ID             string `json:"id"`
	ImageURL       string `json:"image_url"`
	Status         string `json:"status"`
	AmountReceived int64  `json:"payments_amount_received"`
	CountReceived  int64  `json:"payments_count_received"`
	CloseReason    string `json:"close_reason"`
	Error          *struct {
		Code        string `json:"code"`
		Description string `json:"description"`
	} `json:"error"`
}

func (r RazorpayQR) client() *http.Client {
	if r.HTTP != nil {
		return r.HTTP
	}
	return &http.Client{Timeout: 20 * time.Second}
}

func (r RazorpayQR) call(ctx context.Context, a Account, method, path string, body any) (rzpQR, error) {
	var out rzpQR
	if err := need(a.Creds, "keyId", "keySecret"); err != nil {
		return out, err
	}
	var rd io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return out, err
		}
		rd = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(r.BaseURL, "/")+"/v1/payments/qr_codes"+path, rd)
	if err != nil {
		return out, err
	}
	req.SetBasicAuth(a.Creds["keyId"], a.Creds["keySecret"])
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := r.client().Do(req)
	if err != nil {
		return out, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return out, err
	}
	_ = json.Unmarshal(data, &out)
	switch {
	case out.Error != nil && out.Error.Description != "":
		return out, fmt.Errorf("%s (%s)", out.Error.Description, out.Error.Code)
	case res.StatusCode == http.StatusUnauthorized:
		return out, fmt.Errorf("Razorpay didn't accept the key ID and key secret")
	case res.StatusCode/100 != 2:
		return out, fmt.Errorf("HTTP %d from Razorpay", res.StatusCode)
	case out.ID == "":
		return out, fmt.Errorf("unreadable reply from Razorpay")
	}
	return out, nil
}

func (r RazorpayQR) Create(ctx context.Context, a Account, c Charge, payee, note string, closeBy time.Time) (QRCode, error) {
	if c.Currency != "INR" {
		return QRCode{}, fmt.Errorf("Razorpay UPI QR codes take INR only")
	}
	q, err := r.call(ctx, a, http.MethodPost, "", map[string]any{
		"type":           "upi_qr",
		"name":           clip(payee, 60),
		"usage":          "single_use",
		"fixed_amount":   true,
		"payment_amount": c.Amount, // paise
		"description":    clip(note, 120),
		"close_by":       closeBy.Unix(),
		"notes":          map[string]string{"pos_payment": c.ID, "bill": c.Ref},
	})
	if err != nil {
		return QRCode{}, err
	}
	img, err := r.image(ctx, q.ImageURL)
	if err != nil {
		_, _ = r.call(ctx, a, http.MethodPost, "/"+url.PathEscape(q.ID)+"/close", nil) // nobody will see this code
		return QRCode{}, fmt.Errorf("couldn't load the QR code's picture from Razorpay: %w", err)
	}
	return QRCode{Ref: q.ID, Image: img, URL: q.ImageURL}, nil
}

// image downloads the code's picture and returns it as a data: URI.
func (r RazorpayQR) image(ctx context.Context, link string) (string, error) {
	u, err := url.Parse(link)
	if err != nil || (u.Scheme != "https" && !(u.Scheme == "http" && strings.HasPrefix(r.BaseURL, "http://"))) {
		return "", fmt.Errorf("no usable image_url in the reply")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, link, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "image/*")
	res, err := r.client().Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	const max = 2 << 20
	data, err := io.ReadAll(io.LimitReader(res.Body, max+1))
	if err != nil {
		return "", err
	}
	kind := http.DetectContentType(data)
	switch {
	case res.StatusCode/100 != 2:
		return "", fmt.Errorf("HTTP %d", res.StatusCode)
	case len(data) > max:
		return "", fmt.Errorf("the picture is too large")
	case kind != "image/png" && kind != "image/jpeg" && kind != "image/gif" && kind != "image/webp":
		return "", fmt.Errorf("the link is not a picture (%s)", kind)
	}
	return "data:" + kind + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}

func (r RazorpayQR) Status(ctx context.Context, a Account, c Charge, ref string) (string, string, error) {
	q, err := r.call(ctx, a, http.MethodGet, "/"+url.PathEscape(ref), nil)
	if err != nil {
		return "", "", err
	}
	st, msg := rzpStatus(q, c)
	return st, msg, nil
}

// rzpStatus: paid once the full amount was received (or Razorpay closed the code as paid); a code closed any other
// way took no money.
func rzpStatus(q rzpQR, c Charge) (string, string) {
	switch {
	case q.AmountReceived >= c.Amount && q.AmountReceived > 0, q.Status == "closed" && q.CloseReason == "paid":
		return Succeeded, "Paid"
	case q.Status == "closed" && q.CloseReason == "on_demand":
		return Cancelled, "The QR code was closed"
	case q.Status == "closed":
		return Failed, "The QR code expired before it was paid"
	}
	return Pending, "Waiting for the customer to pay"
}

func (r RazorpayQR) Close(ctx context.Context, a Account, c Charge, ref string) error {
	q, err := r.call(ctx, a, http.MethodPost, "/"+url.PathEscape(ref)+"/close", nil)
	if err != nil {
		// Refused: perhaps because it is closed already. See how it ended.
		if st, _, serr := r.Status(ctx, a, c, ref); serr == nil && st != Pending {
			if st == Succeeded {
				return ErrQRPaid
			}
			return nil
		}
		return err
	}
	if st, _ := rzpStatus(q, c); st == Succeeded {
		return ErrQRPaid
	}
	return nil
}

// clip cuts text to at most n characters.
func clip(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}
