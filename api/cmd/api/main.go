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
	"github.com/muhsinmoosa/pos/api/internal/catalog"
	"github.com/muhsinmoosa/pos/api/internal/channels"
	"github.com/muhsinmoosa/pos/api/internal/config"
	"github.com/muhsinmoosa/pos/api/internal/db"
	"github.com/muhsinmoosa/pos/api/internal/httpapi"
	"github.com/muhsinmoosa/pos/api/internal/inventory"
	"github.com/muhsinmoosa/pos/api/internal/sales"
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

	pool, err := db.Open(startCtx, cfg.PostgresURL)
	if err != nil {
		return err
	}
	defer pool.Close()

	fga, err := authz.Open(startCtx, cfg.OpenFGA.APIURL, cfg.OpenFGA.StoreName, cfg.OpenFGA.StoreID, cfg.OpenFGA.ModelID)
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

	bizSvc := business.NewService(pool, fga, outbox)
	features := []httpapi.Feature{
		business.NewHandlers(bizSvc, fga),
		catalog.NewHandlers(catalog.NewService(pool, bizSvc)),
		inventory.NewHandlers(inventory.NewService(pool, bizSvc)),
		sales.NewHandlers(sales.NewService(pool, bizSvc)),
	}
	// Optional module: online orders from Swiggy, Zomato, ... (ONLINE_ORDERS_ENABLED).
	var channelWorker *channels.Worker
	if oo := cfg.OnlineOrders; oo.Enabled {
		sealer, err := channels.NewSealer(oo.Secret)
		if err != nil {
			return err
		}
		providers := map[string]channels.Provider{}
		if oo.UrbanPiperURL != "" {
			providers["urbanpiper"] = channels.NewUrbanPiper(oo.UrbanPiperURL)
		}
		if oo.Sandbox {
			providers["sandbox"] = &channels.Sandbox{}
		}
		chSvc := channels.NewService(pool, bizSvc, channels.Options{Providers: providers, Sealer: sealer, PublicURL: oo.PublicURL})
		features = append(features, channels.NewHandlers(chSvc))
		channelWorker = channels.NewWorker(chSvc)
		slog.Info("online orders enabled", "providers", chSvc.ProviderNames())
	}
	router := httpapi.NewRouter(httpapi.Deps{
		Auth:        auth.NewOry(h.AdminURL, cfg.KratosPublicURL, cfg.KratosAdminURL, h.RequiredScope),
		Users:       users.NewStore(pool),
		Authz:       fga,
		AdminEmails: cfg.PlatformAdminEmails,
		CORSOrigins: cfg.CORSOrigins,
		AuthConfig:  authConfig,
		Features:    features,
	})

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go outbox.Run(ctx)
	if channelWorker != nil {
		go channelWorker.Run(ctx)
	}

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
