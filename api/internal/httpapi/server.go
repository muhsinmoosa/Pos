// Package httpapi wires the Gin router: CORS, public routes, authentication and the feature routes.
package httpapi

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gin-contrib/cors"
	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Feature registers a feature's routes.
type Feature interface {
	RegisterAuthed(r gin.IRoutes)
}

// PublicFeature also has routes that need no sign-in.
type PublicFeature interface {
	RegisterPublic(r gin.IRoutes)
}

type UserSyncer interface {
	Upsert(ctx context.Context, u auth.User) error
}

// AuthConfig is served at GET /public/auth-config so the apps need only the API URL.
type AuthConfig struct {
	Issuer                string                `json:"issuer"`
	AuthorizationEndpoint string                `json:"authorizationEndpoint"`
	TokenEndpoint         string                `json:"tokenEndpoint"`
	RevocationEndpoint    string                `json:"revocationEndpoint"`
	EndSessionEndpoint    string                `json:"endSessionEndpoint"`
	Scopes                []string              `json:"scopes"`
	Clients               map[string]AuthClient `json:"clients"`
}

type AuthClient struct {
	ClientID    string `json:"clientId"`
	RedirectURI string `json:"redirectUri"`
}

type Deps struct {
	Auth        auth.Authenticator
	Users       UserSyncer
	Authz       authz.Writer
	AdminEmails []string // made platform admins on sign-in
	CORSOrigins []string
	AuthConfig  AuthConfig
	Features    []Feature
	// Modules are mounted under /businesses/:bid/<id> and /stores/:sid/<id>, gated on business_modules.
	Modules *module.Registry
	Pool    *pgxpool.Pool
}

func NewRouter(d Deps) *gin.Engine {
	r := gin.New()
	r.Use(gin.Logger(), gin.Recovery())
	// The API authenticates with bearer tokens, never cross-site cookies (no AllowCredentials), so allowing every
	// origin ("*", the default) is safe and lets the packaged Electron app (file:// origin) call it.
	corsCfg := cors.Config{
		AllowMethods:  []string{"GET", "POST", "PUT", "PATCH", "DELETE"},
		AllowHeaders:  []string{"Authorization", "Content-Type", "X-Session-Token"},
		ExposeHeaders: []string{"Content-Disposition"},
		MaxAge:        12 * time.Hour,
	}
	if len(d.CORSOrigins) == 0 || slices.Contains(d.CORSOrigins, "*") {
		corsCfg.AllowAllOrigins = true
	} else {
		corsCfg.AllowOrigins = d.CORSOrigins
	}
	r.Use(cors.New(corsCfg))
	r.HandleMethodNotAllowed = false
	r.NoRoute(func(c *gin.Context) { c.JSON(http.StatusNotFound, gin.H{"error": "not_found"}) })

	r.GET("/health", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"status": "ok"}) })
	r.GET("/public/auth-config", func(c *gin.Context) {
		c.Header("Cache-Control", "public, max-age=300")
		c.JSON(http.StatusOK, d.AuthConfig)
	})
	for _, f := range d.Features {
		if p, ok := f.(PublicFeature); ok {
			p.RegisterPublic(r)
		}
	}

	if d.Modules != nil {
		d.Modules.MountPublic(r)
	}

	authed := r.Group("/", auth.Require(d.Auth), syncUser(d))
	for _, f := range d.Features {
		f.RegisterAuthed(authed)
	}
	if d.Modules != nil {
		d.Modules.Mount(authed, d.Pool)
	}
	return r
}

// syncUser copies the identity into users (staff lists, receipts) and grants the bootstrap platform admins.
// Each user is synced at most once a minute per API instance.
func syncUser(d Deps) gin.HandlerFunc {
	var mu sync.Mutex
	seen := map[auth.User]time.Time{}
	return func(c *gin.Context) {
		u := auth.UserFrom(c)
		mu.Lock()
		last, ok := seen[u]
		mu.Unlock()
		if ok && time.Since(last) < time.Minute {
			c.Next()
			return
		}
		ctx := c.Request.Context()
		if err := d.Users.Upsert(ctx, u); err != nil {
			apperr.Write(c, err)
			return
		}
		if u.EmailVerified && slices.Contains(d.AdminEmails, strings.ToLower(u.Email)) {
			if err := d.Authz.Apply(ctx, []authz.Tuple{{User: authz.User(u.ID), Relation: "admin", Object: authz.PlatformObject}}, nil); err != nil {
				apperr.Write(c, err)
				return
			}
		}
		mu.Lock()
		if len(seen) > 50_000 {
			seen = map[auth.User]time.Time{}
		}
		seen[u] = time.Now()
		mu.Unlock()
		c.Next()
	}
}
