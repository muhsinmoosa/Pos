package messaging

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

// SMS sends through a Twilio-compatible Messages API (POST <base>/Accounts/<sid>/Messages.json, basic auth).
// Many SMS gateways offer the same shape; for others, add a Provider.
type SMS struct {
	BaseURL    string // default https://api.twilio.com/2010-04-01
	AccountSID string
	AuthToken  string
	From       string // sender number or alphanumeric sender ID
	HTTP       *http.Client
}

func (s SMS) Send(ctx context.Context, m Message) (string, error) {
	if m.To == "" {
		return "", ErrNoRecipient
	}
	base := s.BaseURL
	if base == "" {
		base = "https://api.twilio.com/2010-04-01"
	}
	form := url.Values{"To": {m.To}, "From": {s.From}, "Body": {m.Body}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+"/Accounts/"+s.AccountSID+"/Messages.json",
		strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.SetBasicAuth(s.AccountSID, s.AuthToken)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var out struct {
		SID     string `json:"sid"`
		Message string `json:"message"`
	}
	if err := doJSON(s.HTTP, req, &out); err != nil {
		if out.Message != "" {
			return "", fmt.Errorf("sms: %s", out.Message)
		}
		return "", err
	}
	return out.SID, nil
}
