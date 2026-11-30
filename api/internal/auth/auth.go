// Package auth authenticates API callers.
//
// The native apps (Electron desktop, Expo mobile) and the web app sign in with OAuth 2.0 Authorization Code + PKCE
// against Ory Hydra; Hydra's login UI is Ory Kratos, so the token subject is the Kratos identity ID. The API accepts:
//   - Authorization: Bearer <Hydra access token>  — checked with Hydra's introspection endpoint (admin API).
//   - X-Session-Token / the Kratos session cookie   — checked with Kratos' /sessions/whoami (tools, same-site web).
//
// Either way the caller is a User whose ID is the Kratos identity ID, which is also the OpenFGA user `user:<ID>`.
package auth

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

type User struct {
	ID    string `json:"id"`
	Email string `json:"email"`
	Name  string `json:"name,omitempty"`
	// EmailVerified: the person proved they own Email (Kratos verification). Only verified emails are trusted for
	// staff lookups and platform-admin bootstrap, so nobody can sign up with someone else's address to gain access.
	EmailVerified bool `json:"emailVerified"`
}

var ErrUnauthenticated = errors.New("unauthenticated")

// Authenticator finds the caller of a request.
type Authenticator interface {
	Authenticate(r *http.Request) (User, error)
}

const userKey = "auth.user"

// UserFrom returns the user set by Require.
func UserFrom(c *gin.Context) User {
	u, _ := c.Get(userKey)
	user, _ := u.(User)
	return user
}

// SetUser is for tests and middleware.
func SetUser(c *gin.Context, u User) { c.Set(userKey, u) }

// Require rejects requests without a valid token or session.
func Require(a Authenticator) gin.HandlerFunc {
	return func(c *gin.Context) {
		user, err := a.Authenticate(c.Request)
		if err != nil || user.ID == "" {
			c.Header("WWW-Authenticate", `Bearer realm="pos"`)
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
			return
		}
		SetUser(c, user)
		c.Next()
	}
}

// Ory authenticates with Hydra (bearer tokens) and Kratos (sessions, identity traits).
type Ory struct {
	hydraAdmin    string
	kratosPublic  string
	kratosAdmin   string
	requiredScope string
	client        *http.Client

	mu         sync.Mutex
	tokens     map[[32]byte]cachedToken
	identities map[string]cachedIdentity
}

type cachedToken struct {
	sub     string
	expires time.Time
}

type cachedIdentity struct {
	user    User
	expires time.Time
}

const (
	tokenCacheTTL    = 30 * time.Second // a revoked token works at most this much longer
	identityCacheTTL = 5 * time.Minute
)

func NewOry(hydraAdminURL, kratosPublicURL, kratosAdminURL, requiredScope string) *Ory {
	return &Ory{
		hydraAdmin:    strings.TrimRight(hydraAdminURL, "/"),
		kratosPublic:  strings.TrimRight(kratosPublicURL, "/"),
		kratosAdmin:   strings.TrimRight(kratosAdminURL, "/"),
		requiredScope: requiredScope,
		client:        &http.Client{Timeout: 5 * time.Second},
		tokens:        map[[32]byte]cachedToken{},
		identities:    map[string]cachedIdentity{},
	}
}

func (o *Ory) Authenticate(r *http.Request) (User, error) {
	ctx := r.Context()
	if h := r.Header.Get("Authorization"); h != "" {
		token, ok := strings.CutPrefix(h, "Bearer ")
		if !ok || token == "" {
			return User{}, ErrUnauthenticated
		}
		sub, err := o.introspect(ctx, token)
		if err != nil {
			return User{}, err
		}
		return o.identity(ctx, sub)
	}
	if token, cookie := r.Header.Get("X-Session-Token"), r.Header.Get("Cookie"); token != "" || strings.Contains(cookie, "ory_kratos_session") {
		return o.whoami(ctx, cookie, token)
	}
	return User{}, ErrUnauthenticated
}

// introspect asks Hydra whether the access token is active and carries the API scope; returns its subject.
func (o *Ory) introspect(ctx context.Context, token string) (string, error) {
	key := sha256.Sum256([]byte(token))
	now := time.Now()
	o.mu.Lock()
	if c, ok := o.tokens[key]; ok && now.Before(c.expires) {
		o.mu.Unlock()
		return c.sub, nil
	}
	o.mu.Unlock()

	form := url.Values{"token": {token}}
	if o.requiredScope != "" {
		form.Set("scope", o.requiredScope) // Hydra answers active=false when the token lacks it
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.hydraAdmin+"/admin/oauth2/introspect", strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := o.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("hydra introspect: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("hydra introspect: status %d", res.StatusCode)
	}
	var body struct {
		Active    bool   `json:"active"`
		Sub       string `json:"sub"`
		Exp       int64  `json:"exp"`
		TokenType string `json:"token_use"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		return "", err
	}
	if !body.Active || body.Sub == "" || (body.TokenType != "" && body.TokenType != "access_token") {
		return "", ErrUnauthenticated
	}
	expires := now.Add(tokenCacheTTL)
	if body.Exp > 0 && time.Unix(body.Exp, 0).Before(expires) {
		expires = time.Unix(body.Exp, 0)
	}
	o.mu.Lock()
	if len(o.tokens) > 10_000 {
		o.tokens = map[[32]byte]cachedToken{} // crude bound; entries are short-lived anyway
	}
	o.tokens[key] = cachedToken{sub: body.Sub, expires: expires}
	o.mu.Unlock()
	return body.Sub, nil
}

type kratosIdentity struct {
	ID     string `json:"id"`
	State  string `json:"state"`
	Traits struct {
		Email string          `json:"email"`
		Name  json.RawMessage `json:"name"` // "Jane" or {"first": "Jane", "last": "Doe"}
	} `json:"traits"`
	VerifiableAddresses []struct {
		Via      string `json:"via"`
		Value    string `json:"value"`
		Verified bool   `json:"verified"`
	} `json:"verifiable_addresses"`
}

func (k kratosIdentity) user() User {
	u := User{ID: k.ID, Email: strings.ToLower(k.Traits.Email)}
	for _, a := range k.VerifiableAddresses {
		if a.Via == "email" && a.Verified && strings.EqualFold(a.Value, u.Email) {
			u.EmailVerified = true
		}
	}
	var s string
	if json.Unmarshal(k.Traits.Name, &s) == nil {
		u.Name = s
	} else {
		var n struct{ First, Last string }
		if json.Unmarshal(k.Traits.Name, &n) == nil {
			u.Name = strings.TrimSpace(n.First + " " + n.Last)
		}
	}
	return u
}

// identity loads the Kratos identity for an OAuth subject (admin API, cached).
func (o *Ory) identity(ctx context.Context, id string) (User, error) {
	now := time.Now()
	o.mu.Lock()
	if c, ok := o.identities[id]; ok && now.Before(c.expires) {
		o.mu.Unlock()
		return c.user, nil
	}
	o.mu.Unlock()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, o.kratosAdmin+"/admin/identities/"+url.PathEscape(id), nil)
	if err != nil {
		return User{}, err
	}
	res, err := o.client.Do(req)
	if err != nil {
		return User{}, fmt.Errorf("kratos identity: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return User{}, ErrUnauthenticated
	}
	if res.StatusCode != http.StatusOK {
		return User{}, fmt.Errorf("kratos identity: status %d", res.StatusCode)
	}
	var ident kratosIdentity
	if err := json.NewDecoder(res.Body).Decode(&ident); err != nil {
		return User{}, err
	}
	if ident.State != "" && ident.State != "active" {
		return User{}, ErrUnauthenticated
	}
	u := ident.user()
	o.mu.Lock()
	if len(o.identities) > 10_000 {
		o.identities = map[string]cachedIdentity{}
	}
	o.identities[id] = cachedIdentity{user: u, expires: now.Add(identityCacheTTL)}
	o.mu.Unlock()
	return u, nil
}

func (o *Ory) whoami(ctx context.Context, cookie, token string) (User, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, o.kratosPublic+"/sessions/whoami", nil)
	if err != nil {
		return User{}, err
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	if token != "" {
		req.Header.Set("X-Session-Token", token)
	}
	res, err := o.client.Do(req)
	if err != nil {
		return User{}, fmt.Errorf("kratos whoami: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return User{}, ErrUnauthenticated
	}
	var session struct {
		Active   bool           `json:"active"`
		Identity kratosIdentity `json:"identity"`
	}
	if err := json.NewDecoder(res.Body).Decode(&session); err != nil || !session.Active || session.Identity.ID == "" {
		return User{}, ErrUnauthenticated
	}
	return session.Identity.user(), nil
}
