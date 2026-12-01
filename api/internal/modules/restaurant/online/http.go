package online

import (
	"io"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

const maxWebhookBody = 1 << 20

type Handlers struct{ svc *Service }

func NewHandlers(svc *Service) *Handlers { return &Handlers{svc: svc} }

// RegisterPublic: provider webhooks at /public/restaurant/online/:cid/webhook/:token, authenticated by the token.
func (h *Handlers) RegisterPublic(r gin.IRoutes) {
	r.POST("/online/:cid/webhook/:token", func(c *gin.Context) {
		body, err := io.ReadAll(io.LimitReader(c.Request.Body, maxWebhookBody+1))
		if err != nil {
			apperr.Write(c, apperr.Invalidf("body", "unreadable"))
			return
		}
		if len(body) > maxWebhookBody {
			c.AbortWithStatusJSON(http.StatusRequestEntityTooLarge, gin.H{"error": "too_large"})
			return
		}
		err = h.svc.HandleWebhook(c.Request.Context(), c.Param("cid"), c.Param("token"), body)
		apperr.Reply(c, http.StatusOK, gin.H{"ok": true}, err)
	})
}

// Register adds the outlet routes under /stores/:sid/restaurant/online. Online orders themselves are restaurant
// orders (type "online"): see the restaurant module's /orders routes.
func (h *Handlers) Register(r module.Routes) {
	uid := func(c *gin.Context) string { return auth.UserFrom(c).ID }
	s := r.Store

	// providers: names; details: what connecting to each needs (credential fields, the outlet's ID there).
	s.GET("/online/providers", func(c *gin.Context) {
		details := []gin.H{}
		for _, name := range h.svc.ProviderNames() {
			p := h.svc.providers[name]
			fields := p.CredentialFields()
			if fields == nil {
				fields = []string{}
			}
			details = append(details, gin.H{"name": name, "credentialFields": fields, "needsLocationRef": p.NeedsLocationRef()})
		}
		c.JSON(http.StatusOK, gin.H{"providers": h.svc.ProviderNames(), "details": details, "platforms": Platforms})
	})
	s.GET("/online/connections", func(c *gin.Context) {
		list, err := h.svc.Connections(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, list, err)
	})
	s.PUT("/online/connections/:provider", func(c *gin.Context) {
		var in ConnectionInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		conn, err := h.svc.SaveConnection(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"), in)
		apperr.Reply(c, http.StatusOK, conn, err)
	})
	s.DELETE("/online/connections/:provider", func(c *gin.Context) {
		err := h.svc.DeleteConnection(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})
	s.POST("/online/connections/:provider/menu-sync", func(c *gin.Context) {
		err := h.svc.PushMenu(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"))
		apperr.Reply(c, http.StatusAccepted, gin.H{"queued": true}, err)
	})
	s.POST("/online/connections/:provider/store-status", func(c *gin.Context) {
		var in struct {
			Open      *bool    `json:"open"`
			Platforms []string `json:"platforms"`
		}
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		if in.Open == nil {
			apperr.Write(c, apperr.Invalidf("open", "true or false"))
			return
		}
		err := h.svc.SetStoreOpen(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"), in.Platforms, *in.Open)
		apperr.Reply(c, http.StatusAccepted, gin.H{"queued": true}, err)
	})
	s.GET("/online/connections/:provider/jobs", func(c *gin.Context) {
		jobs, err := h.svc.Jobs(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"))
		apperr.Reply(c, http.StatusOK, jobs, err)
	})
	s.POST("/online/connections/:provider/jobs/retry", func(c *gin.Context) {
		err := h.svc.RetryJobs(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"))
		apperr.Reply(c, http.StatusAccepted, gin.H{"queued": true}, err)
	})

	// Online menu: which dishes are listed.
	s.GET("/online/items", func(c *gin.Context) {
		items, err := h.svc.Items(c.Request.Context(), uid(c), c.Param("sid"), c.Query("q"), c.Query("listed") == "true")
		apperr.Reply(c, http.StatusOK, items, err)
	})
	s.PUT("/online/items/:iid", func(c *gin.Context) {
		var in struct {
			Listed *bool `json:"listed"`
		}
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		if in.Listed == nil {
			apperr.Write(c, apperr.Invalidf("listed", "true or false"))
			return
		}
		it, err := h.svc.SetListed(c.Request.Context(), uid(c), c.Param("sid"), c.Param("iid"), *in.Listed)
		apperr.Reply(c, http.StatusOK, it, err)
	})
	// Sandbox: a test order from the online menu. Returns {"orderId": …}; read it from the restaurant orders.
	s.POST("/online/simulate", func(c *gin.Context) {
		id, err := h.svc.Simulate(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusCreated, gin.H{"orderId": id}, err)
	})
}
