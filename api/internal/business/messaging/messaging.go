// Package messaging sends messages to customers (bills, dues reminders, offers) through a Provider per channel:
// WhatsApp (Meta's Cloud API) or SMS (a Twilio-compatible API). Log is the built-in provider for development and
// tests: it only writes the message to the server log, so nothing is ever sent from a test.
package messaging

import (
	"context"
	"errors"
	"log/slog"
	"regexp"
	"strings"
	"sync/atomic"
)

// Message is one message to one phone number (E.164, "+919847012345").
type Message struct {
	Channel string // whatsapp | sms
	To      string
	Body    string // the rendered text (SMS, or a WhatsApp session message)
	// WhatsApp business-initiated messages must use an approved template: its name, language and the values of
	// its {{1}}, {{2}}… parameters, in order.
	Template string
	Language string
	Params   []string
}

type Provider interface {
	Send(ctx context.Context, m Message) (id string, err error)
}

var ErrNoRecipient = errors.New("no phone number to send to")

// Log only logs (development, tests).
type Log struct{ n atomic.Int64 }

func (l *Log) Send(_ context.Context, m Message) (string, error) {
	if m.To == "" {
		return "", ErrNoRecipient
	}
	n := l.n.Add(1)
	slog.Info("message (log provider, not sent)", "channel", m.Channel, "to", m.To, "template", m.Template, "body", m.Body)
	return "log-" + itoa(n), nil
}

func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for ; n > 0; n /= 10 {
		b = append([]byte{byte('0' + n%10)}, b...)
	}
	return string(b)
}

var placeholder = regexp.MustCompile(`\{\{\s*([a-zA-Z_]+)\s*\}\}`)

// Render fills {{name}} placeholders from vars, and returns the values in the order they appear (the
// parameters of a WhatsApp template written the same way). Unknown names become "".
func Render(body string, vars map[string]string) (string, []string) {
	var params []string
	out := placeholder.ReplaceAllStringFunc(body, func(m string) string {
		v := vars[placeholder.FindStringSubmatch(m)[1]]
		params = append(params, v)
		return v
	})
	return strings.TrimSpace(out), params
}

// Phone normalises a phone number to E.164, adding the country's calling code when it has none.
func Phone(raw, country string) string {
	digits := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, raw)
	if digits == "" {
		return ""
	}
	if strings.HasPrefix(strings.TrimSpace(raw), "+") {
		return "+" + digits
	}
	if strings.HasPrefix(digits, "00") {
		return "+" + digits[2:]
	}
	code := callingCodes[country]
	if code == "" {
		return ""
	}
	return "+" + code + strings.TrimLeft(digits, "0")
}

var callingCodes = map[string]string{"IN": "91", "AE": "971", "SA": "966", "GB": "44", "US": "1", "CA": "1", "AU": "61",
	"SG": "65", "MY": "60", "LK": "94", "BD": "880", "NP": "977", "PK": "92", "QA": "974", "KW": "965", "OM": "968",
	"BH": "973", "NZ": "64", "ZA": "27", "KE": "254", "NG": "234", "DE": "49", "FR": "33", "ID": "62", "PH": "63"}
