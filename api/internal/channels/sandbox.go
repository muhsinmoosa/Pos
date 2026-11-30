package channels

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
)

// Sandbox is a provider that calls nobody. Use it to try online orders end to end before a real provider account
// exists: "Simulate order" in the app creates a test order from the store's online menu. Its webhook takes an Event
// as JSON ({"Order": {...}} / {"Status": {...}} / {"Rider": {...}}).
type Sandbox struct {
	mu    sync.Mutex
	Calls []SandboxCall // what would have been sent, for tests
}

type SandboxCall struct {
	Kind         string
	ConnectionID string
	Menu         *Menu
	InStock      []string
	OutOfStock   []string
	Open         *bool
	ExternalID   string
	Status       string
}

func (s *Sandbox) record(c SandboxCall) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.Calls) > 1000 {
		s.Calls = s.Calls[500:]
	}
	s.Calls = append(s.Calls, c)
	slog.Info("sandbox channel call", "kind", c.Kind, "connection", c.ConnectionID, "status", c.Status)
}

// Snapshot returns the recorded calls.
func (s *Sandbox) Snapshot() []SandboxCall {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]SandboxCall(nil), s.Calls...)
}

func (s *Sandbox) CredentialFields() []string { return nil }
func (s *Sandbox) NeedsLocationRef() bool     { return false }

func (s *Sandbox) PushMenu(_ context.Context, c Conn, m Menu) error {
	s.record(SandboxCall{Kind: "menu", ConnectionID: c.ID, Menu: &m})
	return nil
}

func (s *Sandbox) SetStock(_ context.Context, c Conn, inStock, outOfStock []string) error {
	s.record(SandboxCall{Kind: "stock", ConnectionID: c.ID, InStock: inStock, OutOfStock: outOfStock})
	return nil
}

func (s *Sandbox) SetStoreOpen(_ context.Context, c Conn, _ []string, open bool) error {
	s.record(SandboxCall{Kind: "store_status", ConnectionID: c.ID, Open: &open})
	return nil
}

func (s *Sandbox) SetOrderStatus(_ context.Context, c Conn, externalID, status, _ string) error {
	s.record(SandboxCall{Kind: "order_status", ConnectionID: c.ID, ExternalID: externalID, Status: status})
	return nil
}

func (s *Sandbox) ParseWebhook(body []byte) ([]Event, error) {
	var e Event
	if err := json.Unmarshal(body, &e); err != nil {
		return nil, Permanent("sandbox webhook: " + err.Error())
	}
	if e.Order == nil && e.Status == nil && e.Rider == nil {
		return nil, nil
	}
	return []Event{e}, nil
}
