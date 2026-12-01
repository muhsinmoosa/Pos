package online

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
)

// HandleWebhook authenticates a provider notification by the token in its URL and hands its events to the
// restaurant module.
func (s *Service) HandleWebhook(ctx context.Context, connID, token string, body []byte) error {
	if !apperr.IsUUID(connID) {
		return apperr.ErrNotFound
	}
	c, enabled, tokenHash, err := s.loadConn(ctx, strings.ToLower(connID))
	switch {
	case errors.Is(err, apperr.ErrNotFound):
		return err
	case err != nil && tokenHash == nil:
		return err
	case !tokenMatches(token, tokenHash) || !enabled:
		return apperr.ErrNotFound // a wrong token looks like an unknown URL
	}
	// A credentials error (err != nil here) doesn't matter: webhooks don't call the provider.
	p, ok := s.providers[c.Provider]
	if !ok {
		return apperr.ErrNotFound
	}
	events, err := p.ParseWebhook(body)
	if err != nil {
		return apperr.Invalidf("body", err.Error())
	}
	for _, e := range events {
		switch {
		case e.Order != nil:
			id, created, err := s.rest.IngestOrder(ctx, c, *e.Order, body)
			if errors.Is(err, ErrPermanent) {
				return apperr.Invalidf("body", err.Error())
			}
			if err != nil {
				return err
			}
			if created {
				slog.Info("online order received", "store", c.StoreID, "order", id, "platform", e.Order.Platform)
			}
		case e.Status != nil:
			if err := s.rest.ApplyStatus(ctx, c, *e.Status); err != nil {
				return err
			}
		case e.Rider != nil:
			if err := s.rest.ApplyRider(ctx, c, *e.Rider); err != nil {
				return err
			}
		}
	}
	return nil
}

// Simulate makes a test order from the outlet's online menu on its sandbox connection; returns the order ID.
func (s *Service) Simulate(ctx context.Context, userID, storeID string) (string, error) {
	if err := s.biz.RequireStore(ctx, userID, canRunOutlet, storeID); err != nil {
		return "", err
	}
	sb, err := s.connByProvider(ctx, storeID, "sandbox")
	if errors.Is(err, apperr.ErrNotFound) {
		return "", apperr.Invalidf("provider", "connect the sandbox provider to simulate orders")
	}
	if err != nil {
		return "", err
	}
	c, _, _, err := s.loadConn(ctx, sb.ID)
	if err != nil {
		return "", err
	}
	m, err := s.buildMenu(ctx, c)
	if err != nil {
		return "", err
	}
	e := OrderEvent{ExternalID: "SIM-" + uuid.NewString()[:8], PlacedAt: s.now(), CustomerName: "Test customer",
		CustomerPhone: "+910000000000", CustomerAddress: "Sandbox order — not a real customer", PaymentMethod: "prepaid"}
	if len(c.Platforms) > 0 {
		e.Platform = c.Platforms[0]
	}
	e.PlatformOrderID = strings.ToUpper(e.Platform) + "-" + e.ExternalID[4:]
	for _, it := range m.Items {
		if !it.InStock {
			continue
		}
		q := float64(len(e.Lines) + 1)
		e.Lines = append(e.Lines, OrderLineEvent{ItemRef: it.Ref, Name: it.Name, Quantity: q, UnitPrice: it.Price, Total: int64(q) * it.Price})
		e.Subtotal += int64(q) * it.Price
		if len(e.Lines) == 2 {
			break
		}
	}
	if len(e.Lines) == 0 {
		return "", apperr.Invalidf("items", "list at least one available dish online first")
	}
	e.Total = e.Subtotal
	raw, _ := json.Marshal(Event{Order: &e})
	id, _, err := s.rest.IngestOrder(ctx, c, e, raw)
	return id, err
}
