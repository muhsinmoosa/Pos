package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
)

// OAuthClient is a public (PKCE, no secret) Hydra client for one of the apps.
type OAuthClient struct {
	ID                     string
	Name                   string // pos-desktop, pos-mobile, pos-web
	RedirectURI            string
	PostLogoutRedirectURIs []string
}

type hydraClient struct {
	ClientID                string   `json:"client_id,omitempty"`
	ClientName              string   `json:"client_name"`
	GrantTypes              []string `json:"grant_types"`
	ResponseTypes           []string `json:"response_types"`
	Scope                   string   `json:"scope"`
	RedirectURIs            []string `json:"redirect_uris"`
	PostLogoutRedirectURIs  []string `json:"post_logout_redirect_uris,omitempty"`
	TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
	SkipConsent             bool     `json:"skip_consent"`
	AllowedCorsOrigins      []string `json:"allowed_cors_origins,omitempty"`
}

// Scopes the apps ask for: OIDC sign-in, refresh tokens, and the API.
func Scopes(apiScope string) []string {
	return []string{"openid", "offline_access", "email", "profile", apiScope}
}

// EnsureHydraClients finds each client by name (or creates it) and keeps its settings current, filling in IDs.
// Dev convenience, like OpenFGA's store setup: in production set the HYDRA_*_CLIENT_ID variables and the
// clients are left alone. Our own apps are skip_consent (first-party): the sign-in UI's consent route accepts
// them without showing a screen.
func EnsureHydraClients(ctx context.Context, adminURL, apiScope string, corsOrigins []string, clients []*OAuthClient) error {
	hc := &http.Client{}
	for _, c := range clients {
		if c.ID != "" {
			continue
		}
		body := hydraClient{
			ClientName:              c.Name,
			GrantTypes:              []string{"authorization_code", "refresh_token"},
			ResponseTypes:           []string{"code"},
			Scope:                   joinScopes(Scopes(apiScope)),
			RedirectURIs:            []string{c.RedirectURI},
			PostLogoutRedirectURIs:  c.PostLogoutRedirectURIs,
			TokenEndpointAuthMethod: "none",
			SkipConsent:             true,
			AllowedCorsOrigins:      corsOrigins, // the web app calls the token endpoint from the browser
		}
		existing, err := findHydraClient(ctx, hc, adminURL, c.Name)
		if err != nil {
			return err
		}
		method, endpoint := http.MethodPost, adminURL+"/admin/clients"
		if existing != "" {
			body.ClientID = existing
			method, endpoint = http.MethodPut, adminURL+"/admin/clients/"+url.PathEscape(existing)
		}
		raw, _ := json.Marshal(body)
		req, err := http.NewRequestWithContext(ctx, method, endpoint, bytes.NewReader(raw))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := hc.Do(req)
		if err != nil {
			return fmt.Errorf("hydra client %s: %w", c.Name, err)
		}
		respBody, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
		res.Body.Close()
		var out hydraClient
		if res.StatusCode >= 300 || json.Unmarshal(respBody, &out) != nil || out.ClientID == "" {
			return fmt.Errorf("hydra client %s: status %d: %s", c.Name, res.StatusCode, respBody)
		}
		if existing == "" {
			slog.Info("hydra client created", "name", c.Name, "id", out.ClientID)
		}
		c.ID = out.ClientID
	}
	return nil
}

func findHydraClient(ctx context.Context, hc *http.Client, adminURL, name string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, adminURL+"/admin/clients?page_size=500&client_name="+url.QueryEscape(name), nil)
	if err != nil {
		return "", err
	}
	res, err := hc.Do(req)
	if err != nil {
		return "", fmt.Errorf("hydra list clients: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("hydra list clients: status %d", res.StatusCode)
	}
	var list []hydraClient
	if err := json.NewDecoder(res.Body).Decode(&list); err != nil {
		return "", err
	}
	for _, c := range list {
		if c.ClientName == name {
			return c.ClientID, nil
		}
	}
	return "", nil
}

func joinScopes(s []string) string {
	out := ""
	for i, v := range s {
		if i > 0 {
			out += " "
		}
		out += v
	}
	return out
}
