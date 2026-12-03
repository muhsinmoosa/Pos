// Package config loads settings from environment variables (and .env in local dev; real env vars win).
package config

import (
	"fmt"
	"os"
	"strings"
)

type Config struct {
	Production  bool // APP_ENV=production
	Addr        string
	CORSOrigins []string
	PostgresURL string

	// Ory Kratos (identities, login UI). Public API: session whoami for browser sessions;
	// admin API: identity lookups for OAuth subjects.
	KratosPublicURL string
	KratosAdminURL  string

	Hydra   Hydra
	OpenFGA OpenFGA

	// Modules this server offers (MODULES=retail,restaurant); empty = every module in the build.
	Modules []string

	OnlineOrders OnlineOrders

	Integrations Integrations

	// Emails (Kratos identities) made platform admins on sign-in. Bootstrap for the operators.
	PlatformAdminEmails []string
}

// Hydra is the OAuth 2.0 / OIDC server the native apps sign in with.
type Hydra struct {
	PublicURL string // issuer, as the apps reach it
	AdminURL  string // token introspection, client setup (never expose publicly)
	// Scope every access token must carry to use the API.
	RequiredScope string
	// Public clients (PKCE). Empty IDs: the API finds or creates them by name on start (dev).
	DesktopClientID    string
	DesktopRedirectURI string
	MobileClientID     string
	MobileRedirectURI  string
	WebClientID        string
	WebRedirectURI     string
	// Origins of the web app, allowed to call Hydra's token endpoint from the browser.
	WebOrigins []string
	// Where Hydra sends people after logout, per client (must share scheme/host/port with its redirect URI).
	DesktopPostLogoutURI string
	MobilePostLogoutURI  string
	WebPostLogoutURI     string
}

// OnlineOrders configures online ordering for the restaurant module (Swiggy, Zomato… through a provider such as
// UrbanPiper).
type OnlineOrders struct {
	Enabled bool // ONLINE_ORDERS_ENABLED=true registers the routes and starts the worker
	// Encrypts provider credentials at rest. Required in production; changing it makes saved credentials unreadable.
	Secret string
	// The API's address as providers reach it (webhook URLs).
	PublicURL string
	// UrbanPiper API base URL; "off" = UrbanPiper not offered.
	UrbanPiperURL string
	// Offer the "sandbox" provider (simulated orders). Default: on outside production.
	Sandbox bool
}

// Integrations are the outside services of the growth features. Each is offered only when configured.
type Integrations struct {
	// Sandbox offers stand-ins: messages only logged, a fake e-invoice portal, a card terminal that approves.
	// Default: on outside production.
	Sandbox bool
	// WhatsApp Cloud API (Meta).
	WhatsAppURL, WhatsAppPhoneNumberID, WhatsAppToken string
	// SMS through a Twilio-compatible API.
	SMSURL, SMSAccountSID, SMSAuthToken, SMSFrom string
	// E-invoices (India IRN) through a GST Suvidha Provider exposing the IRP API.
	GSPURL, GSPClientID, GSPClientSecret, GSPAuthToken string
	// Card terminals: each provider is offered when its API URL is set; businesses enter their own credentials,
	// sealed with PaymentsSecret (required in production when a provider is offered).
	PineLabsURL, EzetapURL string
	// UPI QR codes confirmed by a provider: Razorpay's QR Codes API, offered when its URL is set
	// (https://api.razorpay.com); businesses enter their own key ID and secret, sealed the same way.
	RazorpayURL    string
	PaymentsSecret string
}

type OpenFGA struct {
	APIURL    string
	StoreName string
	StoreID   string // set in production; empty = find/create by name (dev)
	ModelID   string // set in production; empty = upload model.fga when it changed (dev)
}

func Load() (Config, error) {
	c := Config{
		Production:      env("APP_ENV", "development") == "production",
		Addr:            env("HTTP_ADDR", ":8080"),
		CORSOrigins:     list(env("CORS_ORIGINS", "*")),
		PostgresURL:     env("POSTGRES_URL", "postgres://pos:pos_dev_password@localhost:5432/pos?sslmode=disable"),
		KratosPublicURL: env("KRATOS_PUBLIC_URL", "http://localhost:4433"),
		KratosAdminURL:  env("KRATOS_ADMIN_URL", "http://localhost:4434"),
		Hydra: Hydra{
			PublicURL:            env("HYDRA_PUBLIC_URL", "http://localhost:4444"),
			AdminURL:             env("HYDRA_ADMIN_URL", "http://localhost:4445"),
			RequiredScope:        env("HYDRA_REQUIRED_SCOPE", "pos"),
			DesktopClientID:      os.Getenv("HYDRA_DESKTOP_CLIENT_ID"),
			DesktopRedirectURI:   env("HYDRA_DESKTOP_REDIRECT_URI", "http://127.0.0.1:53682/callback"),
			MobileClientID:       os.Getenv("HYDRA_MOBILE_CLIENT_ID"),
			MobileRedirectURI:    env("HYDRA_MOBILE_REDIRECT_URI", "posapp://callback"),
			WebClientID:          os.Getenv("HYDRA_WEB_CLIENT_ID"),
			WebRedirectURI:       env("HYDRA_WEB_REDIRECT_URI", "http://localhost:5173/callback"),
			WebOrigins:           list(env("HYDRA_WEB_ORIGINS", "http://localhost:5173")),
			DesktopPostLogoutURI: env("HYDRA_DESKTOP_POST_LOGOUT_URI", "http://127.0.0.1:53682/logout"),
			MobilePostLogoutURI:  env("HYDRA_MOBILE_POST_LOGOUT_URI", "posapp://callback"),
			WebPostLogoutURI:     env("HYDRA_WEB_POST_LOGOUT_URI", "http://localhost:5173/"),
		},
		OpenFGA: OpenFGA{
			APIURL:    env("OPENFGA_API_URL", "http://localhost:8081"),
			StoreName: env("OPENFGA_STORE_NAME", "pos"),
			StoreID:   os.Getenv("OPENFGA_STORE_ID"),
			ModelID:   os.Getenv("OPENFGA_MODEL_ID"),
		},
		Modules:             list(strings.ToLower(os.Getenv("MODULES"))),
		PlatformAdminEmails: list(strings.ToLower(os.Getenv("PLATFORM_ADMIN_EMAILS"))),
	}
	sandboxDefault := "true"
	if c.Production {
		sandboxDefault = "false"
	}
	c.OnlineOrders = OnlineOrders{
		Enabled:       env("ONLINE_ORDERS_ENABLED", "false") == "true",
		Secret:        os.Getenv("ONLINE_ORDERS_SECRET"),
		PublicURL:     env("PUBLIC_API_URL", "http://localhost:8080"),
		UrbanPiperURL: env("URBANPIPER_API_URL", "https://pos-int.urbanpiper.com"),
		Sandbox:       env("ONLINE_ORDERS_SANDBOX", sandboxDefault) == "true",
	}
	c.Integrations = Integrations{
		Sandbox:               env("INTEGRATIONS_SANDBOX", sandboxDefault) == "true",
		WhatsAppURL:           os.Getenv("WHATSAPP_API_URL"),
		WhatsAppPhoneNumberID: os.Getenv("WHATSAPP_PHONE_NUMBER_ID"),
		WhatsAppToken:         os.Getenv("WHATSAPP_TOKEN"),
		SMSURL:                os.Getenv("SMS_API_URL"),
		SMSAccountSID:         os.Getenv("SMS_ACCOUNT_SID"),
		SMSAuthToken:          os.Getenv("SMS_AUTH_TOKEN"),
		SMSFrom:               os.Getenv("SMS_FROM"),
		GSPURL:                os.Getenv("EINVOICE_GSP_URL"),
		GSPClientID:           os.Getenv("EINVOICE_GSP_CLIENT_ID"),
		GSPClientSecret:       os.Getenv("EINVOICE_GSP_CLIENT_SECRET"),
		GSPAuthToken:          os.Getenv("EINVOICE_GSP_AUTH_TOKEN"),
		PineLabsURL:           os.Getenv("PINELABS_API_URL"),
		EzetapURL:             os.Getenv("EZETAP_API_URL"),
		RazorpayURL:           os.Getenv("RAZORPAY_API_URL"),
		PaymentsSecret:        os.Getenv("PAYMENTS_SECRET"),
	}
	if c.Integrations.PaymentsSecret == "" {
		if c.Production && (c.Integrations.PineLabsURL != "" || c.Integrations.EzetapURL != "" || c.Integrations.RazorpayURL != "") {
			return c, fmt.Errorf("production needs PAYMENTS_SECRET when a card terminal or UPI QR provider is configured")
		}
		c.Integrations.PaymentsSecret = "development-only-payments-secret"
	}
	if c.OnlineOrders.UrbanPiperURL == "off" {
		c.OnlineOrders.UrbanPiperURL = ""
	}
	if c.OnlineOrders.Enabled && c.OnlineOrders.Secret == "" {
		if c.Production {
			return c, fmt.Errorf("production needs ONLINE_ORDERS_SECRET when ONLINE_ORDERS_ENABLED=true")
		}
		c.OnlineOrders.Secret = "development-only-online-orders-secret"
	}
	if c.Production {
		var missing []string
		for name, v := range map[string]string{
			"OPENFGA_STORE_ID":        c.OpenFGA.StoreID,
			"OPENFGA_MODEL_ID":        c.OpenFGA.ModelID,
			"HYDRA_DESKTOP_CLIENT_ID": c.Hydra.DesktopClientID,
			"HYDRA_MOBILE_CLIENT_ID":  c.Hydra.MobileClientID,
			"HYDRA_WEB_CLIENT_ID":     c.Hydra.WebClientID,
		} {
			if v == "" {
				missing = append(missing, name)
			}
		}
		if len(missing) > 0 {
			return c, fmt.Errorf("production needs %s", strings.Join(missing, ", "))
		}
	}
	return c, nil
}

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func list(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}
