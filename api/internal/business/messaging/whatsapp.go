package messaging

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// WhatsApp sends through Meta's WhatsApp Cloud API (graph.facebook.com/<version>/<phone number ID>/messages).
// With a Template the message is a template message; otherwise a plain text one (only allowed within 24 hours of
// the customer writing to the business).
type WhatsApp struct {
	BaseURL       string // default https://graph.facebook.com/v21.0
	PhoneNumberID string
	Token         string
	HTTP          *http.Client
}

func (w WhatsApp) Send(ctx context.Context, m Message) (string, error) {
	if m.To == "" {
		return "", ErrNoRecipient
	}
	body := map[string]any{"messaging_product": "whatsapp", "to": strings.TrimPrefix(m.To, "+")}
	if m.Template != "" {
		params := make([]map[string]string, len(m.Params))
		for i, p := range m.Params {
			params[i] = map[string]string{"type": "text", "text": p}
		}
		lang := m.Language
		if lang == "" {
			lang = "en"
		}
		tpl := map[string]any{"name": m.Template, "language": map[string]string{"code": lang}}
		if len(params) > 0 {
			tpl["components"] = []map[string]any{{"type": "body", "parameters": params}}
		}
		body["type"], body["template"] = "template", tpl
	} else {
		body["type"], body["text"] = "text", map[string]string{"body": m.Body}
	}
	base := w.BaseURL
	if base == "" {
		base = "https://graph.facebook.com/v21.0"
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+"/"+w.PhoneNumberID+"/messages", bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+w.Token)
	req.Header.Set("Content-Type", "application/json")
	var out struct {
		Messages []struct {
			ID string `json:"id"`
		} `json:"messages"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := doJSON(w.HTTP, req, &out); err != nil {
		if out.Error != nil {
			return "", fmt.Errorf("whatsapp: %s", out.Error.Message)
		}
		return "", err
	}
	if len(out.Messages) == 0 {
		return "", fmt.Errorf("whatsapp: no message id in the answer")
	}
	return out.Messages[0].ID, nil
}

func doJSON(hc *http.Client, req *http.Request, out any) error {
	if hc == nil {
		hc = &http.Client{Timeout: 20 * time.Second}
	}
	res, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	_ = json.Unmarshal(data, out)
	if res.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d", res.StatusCode)
	}
	return nil
}
