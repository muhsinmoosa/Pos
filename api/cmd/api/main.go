// Command api is the POS REST API.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/joho/godotenv"

	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/business/einvoice"
	"github.com/muhsinmoosa/pos/api/internal/business/messaging"
	"github.com/muhsinmoosa/pos/api/internal/business/payments"
	"github.com/muhsinmoosa/pos/api/internal/config"
	"github.com/muhsinmoosa/pos/api/internal/db"
	"github.com/muhsinmoosa/pos/api/internal/httpapi"
	"github.com/muhsinmoosa/pos/api/internal/modules"
	"github.com/muhsinmoosa/pos/api/internal/modules/restaurant/online"
	"github.com/muhsinmoosa/pos/api/internal/users"
)

func main() {
	// `api healthcheck` for the container HEALTHCHECK (the image has no shell or curl).
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		addr := os.Getenv("HTTP_ADDR")
		if addr == "" {
			addr = ":8080"
		}
		if strings.HasPrefix(addr, ":") {
			addr = "127.0.0.1" + addr
		}
		res, err := (&http.Client{Timeout: 3 * time.Second}).Get("http://" + addr + "/health")
		if err != nil || res.StatusCode != http.StatusOK {
			os.Exit(1)
		}
		return
	}
	if err := run(); err != nil {
		slog.Error("api stopped", "err", err)
		os.Exit(1)
	}
}

// moduleSettings turns config into the modules' settings (online ordering for restaurants).
func moduleSettings(cfg config.Config) (modules.Settings, error) {
	var s modules.Settings
	if oo := cfg.OnlineOrders; oo.Enabled {
		sealer, err := online.NewSealer(oo.Secret)
		if err != nil {
			return s, err
		}
		providers := map[string]online.Provider{}
		if oo.UrbanPiperURL != "" {
			providers["urbanpiper"] = online.NewUrbanPiper(oo.UrbanPiperURL)
		}
		if oo.Sandbox {
			providers["sandbox"] = &online.Sandbox{}
		}
		s.Restaurant.Online = &online.Options{Providers: providers, Sealer: sealer, PublicURL: oo.PublicURL}
		slog.Info("online orders enabled", "providers", len(providers))
	}
	return s, nil
}

// integrations turns config into the growth features' providers (messages, e-invoices, card terminals).
func integrations(cfg config.Integrations) (business.Integrations, error) {
	in := business.Integrations{Messaging: map[string]messaging.Provider{}, EInvoice: map[string]einvoice.Provider{},
		Terminals: map[string]payments.Terminal{}, UPIQR: map[string]payments.QR{}}
	if cfg.Sandbox {
		in = business.DevIntegrations()
	}
	if cfg.WhatsAppPhoneNumberID != "" && cfg.WhatsAppToken != "" {
		in.Messaging["whatsapp"] = messaging.WhatsApp{BaseURL: cfg.WhatsAppURL, PhoneNumberID: cfg.WhatsAppPhoneNumberID, Token: cfg.WhatsAppToken}
	}
	if cfg.SMSAccountSID != "" && cfg.SMSAuthToken != "" {
		in.Messaging["sms"] = messaging.SMS{BaseURL: cfg.SMSURL, AccountSID: cfg.SMSAccountSID, AuthToken: cfg.SMSAuthToken, From: cfg.SMSFrom}
	}
	if cfg.GSPURL != "" {
		in.EInvoice["gsp"] = einvoice.GSP{BaseURL: cfg.GSPURL, ClientID: cfg.GSPClientID, ClientSecret: cfg.GSPClientSecret, AuthToken: cfg.GSPAuthToken}
	}
	if cfg.PineLabsURL != "" {
		in.Terminals["pinelabs"] = payments.PineLabs{BaseURL: cfg.PineLabsURL}
	}
	if cfg.EzetapURL != "" {
		in.Terminals["razorpay_pos"] = payments.Ezetap{BaseURL: cfg.EzetapURL}
	}
	if cfg.RazorpayURL != "" {
		in.UPIQR["razorpay"] = payments.RazorpayQR{BaseURL: cfg.RazorpayURL}
	}
	sealer, err := payments.NewSealer(cfg.PaymentsSecret)
	if err != nil {
		return in, err
	}
	in.Sealer = sealer
	return in, nil
}

func run() error {
	_ = godotenv.Load() // .env is optional; real env vars win
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if os.Getenv("LOG_FORMAT") == "json" {
		slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	}

	startCtx, cancelStart := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancelStart()

	// Modules: what this server offers (MODULES, default all). Each brings migrations, permissions and routes.
	settings, err := moduleSettings(cfg)
	if err != nil {
		return err
	}
	mods, err := modules.Select(cfg.Modules, settings)
	if err != nil {
		return err
	}
	reg, err := modules.Registry(mods)
	if err != nil {
		return err
	}
	pool, err := db.Open(startCtx, cfg.PostgresURL, modules.Migrations(mods)...)
	if err != nil {
		return err
	}
	defer pool.Close()

	files, err := modules.Model(mods)
	if err != nil {
		return err
	}
	model, err := authz.BuildModel(files...)
	if err != nil {
		return err
	}
	fga, err := authz.Open(startCtx, cfg.OpenFGA.APIURL, cfg.OpenFGA.StoreName, cfg.OpenFGA.StoreID, cfg.OpenFGA.ModelID, model)
	if err != nil {
		return err
	}
	outbox := authz.NewOutbox(pool, fga)

	h := cfg.Hydra
	clients := map[string]*auth.OAuthClient{
		"desktop": {ID: h.DesktopClientID, Name: "pos-desktop", RedirectURI: h.DesktopRedirectURI, PostLogoutRedirectURIs: []string{h.DesktopPostLogoutURI}},
		"mobile":  {ID: h.MobileClientID, Name: "pos-mobile", RedirectURI: h.MobileRedirectURI, PostLogoutRedirectURIs: []string{h.MobilePostLogoutURI}},
		"web":     {ID: h.WebClientID, Name: "pos-web", RedirectURI: h.WebRedirectURI, PostLogoutRedirectURIs: []string{h.WebPostLogoutURI}},
	}
	if err := auth.EnsureHydraClients(startCtx, h.AdminURL, h.RequiredScope, h.WebOrigins,
		[]*auth.OAuthClient{clients["desktop"], clients["mobile"], clients["web"]}); err != nil {
		return err
	}
	issuer := strings.TrimRight(h.PublicURL, "/")
	authConfig := httpapi.AuthConfig{
		Issuer:                issuer,
		AuthorizationEndpoint: issuer + "/oauth2/auth",
		TokenEndpoint:         issuer + "/oauth2/token",
		RevocationEndpoint:    issuer + "/oauth2/revoke",
		EndSessionEndpoint:    issuer + "/oauth2/sessions/logout",
		Scopes:                auth.Scopes(h.RequiredScope),
		Clients:               map[string]httpapi.AuthClient{},
	}
	for name, c := range clients {
		authConfig.Clients[name] = httpapi.AuthClient{ClientID: c.ID, RedirectURI: c.RedirectURI}
	}

	bizSvc := business.NewService(pool, fga, outbox, reg)
	integ, err := integrations(cfg.Integrations)
	if err != nil {
		return err
	}
	bizSvc.SetIntegrations(integ)
	modules.Wire(mods, pool, bizSvc)
	router := httpapi.NewRouter(httpapi.Deps{
		Auth:        auth.NewOry(h.AdminURL, cfg.KratosPublicURL, cfg.KratosAdminURL, h.RequiredScope),
		Users:       users.NewStore(pool),
		Authz:       fga,
		AdminEmails: cfg.PlatformAdminEmails,
		CORSOrigins: cfg.CORSOrigins,
		AuthConfig:  authConfig,
		Features:    []httpapi.Feature{business.NewHandlers(bizSvc, fga)},
		Modules:     reg,
		Pool:        pool,
	})

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go outbox.Run(ctx)
	go bizSvc.RunCampaigns(ctx) // offers by WhatsApp/SMS, a few at a time
	reg.Run(ctx)                // modules' background work

	srv := &http.Server{Addr: cfg.Addr, Handler: router, ReadHeaderTimeout: 10 * time.Second}
	errc := make(chan error, 1)
	go func() {
		slog.Info("api listening", "addr", cfg.Addr)
		errc <- srv.ListenAndServe()
	}()
	select {
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("http: %w", err)
		}
	case <-ctx.Done():
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}
