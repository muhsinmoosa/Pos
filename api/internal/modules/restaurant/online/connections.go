package online

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
)

type Service struct {
	pool      *pgxpool.Pool
	biz       *business.Service
	rest      Restaurant
	providers map[string]Provider
	sealer    *Sealer
	publicURL string
	now       func() time.Time
}

type Options struct {
	// Providers by name ("urbanpiper", "sandbox"). Only these can be connected.
	Providers map[string]Provider
	Sealer    *Sealer
	// PublicURL is the API's address as providers reach it, for webhook URLs.
	PublicURL string
}

// Permissions this package checks (relations from restaurant.fga and core.fga).
const (
	canRunOutlet   authz.Relation = "can_run_outlet"
	canManageStore authz.Relation = "can_manage_store"
)

func NewService(pool *pgxpool.Pool, biz *business.Service, rest Restaurant, o Options) *Service {
	return &Service{pool: pool, biz: biz, rest: rest, providers: o.Providers, sealer: o.Sealer,
		publicURL: strings.TrimRight(o.PublicURL, "/"), now: time.Now}
}

// Connection is a store's link to a provider, as the apps see it. Credentials are never returned.
type Connection struct {
	ID               string    `json:"id"`
	StoreID          string    `json:"storeId"`
	Provider         string    `json:"provider"`
	Platforms        []string  `json:"platforms"`
	LocationRef      string    `json:"locationRef"`
	Enabled          bool      `json:"enabled"`
	CredentialFields []string  `json:"credentialFields"`
	HasCredentials   bool      `json:"hasCredentials"`
	WebhookURL       string    `json:"webhookUrl"` // ends in "<token>"; the token is shown once, in WebhookToken
	WebhookToken     string    `json:"webhookToken,omitempty"`
	PendingJobs      int       `json:"pendingJobs"`
	FailedJobs       int       `json:"failedJobs"`
	LastError        string    `json:"lastError"`
	CreatedAt        time.Time `json:"createdAt"`
	UpdatedAt        time.Time `json:"updatedAt"`
}

// ConnectionInput connects a store or changes its connection. Credentials nil = keep the saved ones.
type ConnectionInput struct {
	Platforms          []string          `json:"platforms"`
	LocationRef        string            `json:"locationRef"`
	Enabled            *bool             `json:"enabled"`
	Credentials        map[string]string `json:"credentials"`
	RotateWebhookToken bool              `json:"rotateWebhookToken"`
}

// ProviderNames lists the providers this API can connect to.
func (s *Service) ProviderNames() []string {
	out := make([]string, 0, len(s.providers))
	for n := range s.providers {
		out = append(out, n)
	}
	slices.Sort(out)
	return out
}

func (s *Service) provider(name string) (Provider, error) {
	p, ok := s.providers[name]
	if !ok {
		return nil, apperr.ErrNotFound
	}
	return p, nil
}

const connSelect = `SELECT c.id, c.store_id, c.provider, c.platforms, c.location_ref, c.enabled, c.credentials IS NOT NULL,
	c.created_at, c.updated_at,
	(SELECT count(*) FROM restaurant_channel_jobs j WHERE j.connection_id = c.id AND j.done_at IS NULL AND NOT j.failed),
	(SELECT count(*) FROM restaurant_channel_jobs j WHERE j.connection_id = c.id AND j.failed),
	COALESCE((SELECT j.last_error FROM restaurant_channel_jobs j WHERE j.connection_id = c.id AND j.last_error <> ''
		ORDER BY j.id DESC LIMIT 1), '')
	FROM restaurant_channel_connections c`

func (s *Service) scanConn(row pgx.Row) (Connection, error) {
	var c Connection
	err := row.Scan(&c.ID, &c.StoreID, &c.Provider, &c.Platforms, &c.LocationRef, &c.Enabled, &c.HasCredentials,
		&c.CreatedAt, &c.UpdatedAt, &c.PendingJobs, &c.FailedJobs, &c.LastError)
	if err != nil {
		return c, err
	}
	if p, ok := s.providers[c.Provider]; ok {
		c.CredentialFields = p.CredentialFields()
	}
	if c.CredentialFields == nil {
		c.CredentialFields = []string{}
	}
	c.WebhookURL = s.webhookURL(c.ID, "<token>")
	return c, nil
}

func (s *Service) webhookURL(id, token string) string {
	return s.publicURL + "/public/restaurant/online/" + id + "/webhook/" + token
}

// Connections lists an outlet's connections. Everyone working there may see them (the apps show online orders
// when the outlet has one).
func (s *Service) Connections(ctx context.Context, userID, storeID string) ([]Connection, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanView, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, connSelect+` WHERE c.store_id = $1 ORDER BY c.provider`, storeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Connection{}
	for rows.Next() {
		c, err := s.scanConn(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Service) connByProvider(ctx context.Context, storeID, provider string) (Connection, error) {
	c, err := s.scanConn(s.pool.QueryRow(ctx, connSelect+` WHERE c.store_id = $1 AND c.provider = $2`, storeID, provider))
	if errors.Is(err, pgx.ErrNoRows) {
		return c, apperr.ErrNotFound
	}
	return c, err
}

func cleanPlatforms(in []string) ([]string, error) {
	out := []string{}
	for _, p := range in {
		p = strings.ToLower(strings.TrimSpace(p))
		if !slices.Contains(Platforms, p) {
			return nil, apperr.Invalidf("platforms", "one or more of "+strings.Join(Platforms, ", "))
		}
		if !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	if len(out) == 0 {
		return nil, apperr.Invalidf("platforms", "choose at least one platform")
	}
	slices.Sort(out)
	return out, nil
}

// SaveConnection connects the store to a provider, or updates the connection. Business owners and admins only.
func (s *Service) SaveConnection(ctx context.Context, userID, storeID, providerName string, in ConnectionInput) (Connection, error) {
	if err := s.biz.RequireStore(ctx, userID, canManageStore, storeID); err != nil {
		return Connection{}, err
	}
	p, err := s.provider(providerName)
	if err != nil {
		return Connection{}, err
	}
	platforms, err := cleanPlatforms(in.Platforms)
	if err != nil {
		return Connection{}, err
	}
	locationRef := strings.TrimSpace(in.LocationRef)
	if len(locationRef) > 100 {
		return Connection{}, apperr.Invalidf("locationRef", "too long")
	}
	if p.NeedsLocationRef() && locationRef == "" {
		return Connection{}, apperr.Invalidf("locationRef", "the store's ID at "+providerName+" is required")
	}
	var sealed []byte
	if in.Credentials != nil {
		creds := map[string]string{}
		for _, f := range p.CredentialFields() {
			v := strings.TrimSpace(in.Credentials[f])
			if v == "" || len(v) > 500 {
				return Connection{}, apperr.Invalidf("credentials."+f, "required")
			}
			creds[f] = v
		}
		if sealed, err = s.sealer.Seal(creds); err != nil {
			return Connection{}, err
		}
	}
	enabled := in.Enabled == nil || *in.Enabled
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Connection{}, err
	}

	existing, err := s.connByProvider(ctx, storeID, providerName)
	isNew := errors.Is(err, apperr.ErrNotFound)
	if err != nil && !isNew {
		return Connection{}, err
	}
	if isNew && sealed == nil && len(p.CredentialFields()) > 0 {
		return Connection{}, apperr.Invalidf("credentials", "required to connect")
	}
	var token string
	var tokenHash []byte
	if isNew || in.RotateWebhookToken {
		if token, tokenHash, err = newToken(); err != nil {
			return Connection{}, err
		}
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if isNew {
			return tx.QueryRow(ctx, `INSERT INTO restaurant_channel_connections (store_id, business_id, provider, platforms, location_ref,
				credentials, webhook_token_hash, enabled) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
				storeID, businessID, providerName, platforms, locationRef, sealed, tokenHash, enabled).Scan(&id)
		}
		id = existing.ID
		_, err := tx.Exec(ctx, `UPDATE restaurant_channel_connections SET platforms = $2, location_ref = $3, enabled = $4,
			credentials = COALESCE($5, credentials), webhook_token_hash = COALESCE($6, webhook_token_hash), updated_at = now()
			WHERE id = $1`, id, platforms, locationRef, enabled, sealed, tokenHash)
		if err != nil {
			return err
		}
		if existing.LocationRef != locationRef || !slices.Equal(existing.Platforms, platforms) {
			// The provider side changed: send everything again.
			if _, err := tx.Exec(ctx, `DELETE FROM restaurant_channel_item_state WHERE connection_id = $1`, id); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Connection{}, err
	}
	if enabled {
		if err := s.enqueueMenu(ctx, s.pool, id, 0); err != nil {
			return Connection{}, err
		}
	}
	c, err := s.connByProvider(ctx, storeID, providerName)
	if token != "" {
		c.WebhookToken = token
		c.WebhookURL = s.webhookURL(c.ID, token)
	}
	return c, err
}

// DeleteConnection disconnects the outlet from a provider. Past online orders are kept (their connection becomes
// empty).
func (s *Service) DeleteConnection(ctx context.Context, userID, storeID, providerName string) error {
	if err := s.biz.RequireStore(ctx, userID, canManageStore, storeID); err != nil {
		return err
	}
	var open int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM restaurant_orders o JOIN restaurant_channel_connections c ON c.id = o.connection_id
		WHERE c.store_id = $1 AND c.provider = $2 AND o.online_status IN ('placed', 'accepted', 'ready')`, storeID, providerName).Scan(&open); err != nil {
		return err
	}
	if open > 0 {
		return &apperr.Conflict{Field: "provider", Message: "finish or cancel the open online orders first, or disable the connection instead"}
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM restaurant_channel_connections WHERE store_id = $1 AND provider = $2`, storeID, providerName)
	if err == nil && tag.RowsAffected() == 0 {
		return apperr.ErrNotFound
	}
	return err
}

// SetStoreOpen opens or closes the store for online orders on the given platforms (all when empty).
func (s *Service) SetStoreOpen(ctx context.Context, userID, storeID, providerName string, platforms []string, open bool) error {
	if err := s.biz.RequireStore(ctx, userID, canRunOutlet, storeID); err != nil {
		return err
	}
	c, err := s.connByProvider(ctx, storeID, providerName)
	if err != nil {
		return err
	}
	if len(platforms) == 0 {
		platforms = c.Platforms
	} else if platforms, err = cleanPlatforms(platforms); err != nil {
		return err
	}
	return s.enqueue(ctx, s.pool, c.ID, "store_status", map[string]any{"platforms": platforms, "open": open})
}

// PushMenu sends the store's online menu to the provider now.
func (s *Service) PushMenu(ctx context.Context, userID, storeID, providerName string) error {
	if err := s.biz.RequireStore(ctx, userID, canRunOutlet, storeID); err != nil {
		return err
	}
	c, err := s.connByProvider(ctx, storeID, providerName)
	if err != nil {
		return err
	}
	if !c.Enabled {
		return apperr.Invalidf("enabled", "the connection is disabled")
	}
	return s.enqueueMenu(ctx, s.pool, c.ID, 0)
}

// Job is a provider call, for troubleshooting.
type Job struct {
	ID        int64      `json:"id"`
	Kind      string     `json:"kind"`
	Attempts  int        `json:"attempts"`
	Status    string     `json:"status"` // pending | done | failed
	LastError string     `json:"lastError"`
	RunAfter  time.Time  `json:"runAfter"`
	DoneAt    *time.Time `json:"doneAt"`
	CreatedAt time.Time  `json:"createdAt"`
}

// Jobs lists a connection's recent provider calls. Failed jobs can be retried with RetryJobs.
func (s *Service) Jobs(ctx context.Context, userID, storeID, providerName string) ([]Job, error) {
	if err := s.biz.RequireStore(ctx, userID, canRunOutlet, storeID); err != nil {
		return nil, err
	}
	c, err := s.connByProvider(ctx, storeID, providerName)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, kind, attempts, done_at, failed, last_error, run_after, created_at
		FROM restaurant_channel_jobs WHERE connection_id = $1 ORDER BY id DESC LIMIT 50`, c.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Job{}
	for rows.Next() {
		var j Job
		var failed bool
		if err := rows.Scan(&j.ID, &j.Kind, &j.Attempts, &j.DoneAt, &failed, &j.LastError, &j.RunAfter, &j.CreatedAt); err != nil {
			return nil, err
		}
		switch {
		case failed:
			j.Status = "failed"
		case j.DoneAt != nil:
			j.Status = "done"
		default:
			j.Status = "pending"
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

// RetryJobs queues a connection's failed calls again (after fixing credentials, for example).
func (s *Service) RetryJobs(ctx context.Context, userID, storeID, providerName string) error {
	if err := s.biz.RequireStore(ctx, userID, canRunOutlet, storeID); err != nil {
		return err
	}
	c, err := s.connByProvider(ctx, storeID, providerName)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `UPDATE restaurant_channel_jobs SET failed = false, attempts = 0, run_after = now()
		WHERE connection_id = $1 AND failed`, c.ID)
	return err
}

// loadConn reads a connection with decrypted credentials, for provider calls and webhooks.
func (s *Service) loadConn(ctx context.Context, id string) (Conn, bool, []byte, error) {
	var c Conn
	var sealed, tokenHash []byte
	var enabled bool
	err := s.pool.QueryRow(ctx, `SELECT id, store_id, business_id, provider, location_ref, platforms, credentials, enabled,
		webhook_token_hash FROM restaurant_channel_connections WHERE id = $1`, id).
		Scan(&c.ID, &c.StoreID, &c.BusinessID, &c.Provider, &c.LocationRef, &c.Platforms, &sealed, &enabled, &tokenHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, false, nil, apperr.ErrNotFound
	}
	if err != nil {
		return c, false, nil, err
	}
	if c.Credentials, err = s.sealer.Open(sealed); err != nil {
		return c, enabled, tokenHash, err
	}
	return c, enabled, tokenHash, nil
}
