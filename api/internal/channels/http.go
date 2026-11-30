package channels

import (
	"io"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/business"
)

const maxWebhookBody = 1 << 20

type Handlers struct{ svc *Service }

func NewHandlers(svc *Service) *Handlers { return &Handlers{svc: svc} }

// RegisterPublic: provider webhooks, authenticated by the secret token in the URL.
func (h *Handlers) RegisterPublic(r gin.IRoutes) {
	r.POST("/public/channels/:cid/webhook/:token", func(c *gin.Context) {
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

func (h *Handlers) RegisterAuthed(r gin.IRoutes) {
	uid := func(c *gin.Context) string { return auth.UserFrom(c).ID }

	// Connections
	r.GET("/channels/providers", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"providers": h.svc.ProviderNames(), "platforms": Platforms})
	})
	r.GET("/stores/:sid/channels", func(c *gin.Context) {
		list, err := h.svc.Connections(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, list, err)
	})
	r.PUT("/stores/:sid/channels/:provider", func(c *gin.Context) {
		var in ConnectionInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		conn, err := h.svc.SaveConnection(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"), in)
		apperr.Reply(c, http.StatusOK, conn, err)
	})
	r.DELETE("/stores/:sid/channels/:provider", func(c *gin.Context) {
		err := h.svc.DeleteConnection(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})
	r.POST("/stores/:sid/channels/:provider/menu-sync", func(c *gin.Context) {
		err := h.svc.PushMenu(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"))
		apperr.Reply(c, http.StatusAccepted, gin.H{"queued": true}, err)
	})
	r.POST("/stores/:sid/channels/:provider/store-status", func(c *gin.Context) {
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
	r.GET("/stores/:sid/channels/:provider/jobs", func(c *gin.Context) {
		jobs, err := h.svc.Jobs(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"))
		apperr.Reply(c, http.StatusOK, jobs, err)
	})
	r.POST("/stores/:sid/channels/:provider/jobs/retry", func(c *gin.Context) {
		err := h.svc.RetryJobs(c.Request.Context(), uid(c), c.Param("sid"), c.Param("provider"))
		apperr.Reply(c, http.StatusAccepted, gin.H{"queued": true}, err)
	})

	// Online menu
	r.GET("/stores/:sid/channel-items", func(c *gin.Context) {
		limit, offset := business.Paging(c)
		items, total, err := h.svc.Items(c.Request.Context(), uid(c), c.Param("sid"),
			ItemQuery{Q: c.Query("q"), ListedOnly: c.Query("listed") == "true", Limit: limit, Offset: offset})
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	r.PUT("/stores/:sid/channel-items/:pid", func(c *gin.Context) {
		var in ItemInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		it, err := h.svc.UpdateItem(c.Request.Context(), uid(c), c.Param("sid"), c.Param("pid"), in)
		apperr.Reply(c, http.StatusOK, it, err)
	})

	// Orders
	r.GET("/stores/:sid/online-orders", func(c *gin.Context) {
		limit, offset := business.Paging(c)
		items, total, err := h.svc.Orders(c.Request.Context(), uid(c), c.Param("sid"),
			OrderQuery{Status: c.Query("status"), Limit: limit, Offset: offset})
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	r.POST("/stores/:sid/online-orders/simulate", func(c *gin.Context) {
		o, err := h.svc.Simulate(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusCreated, o, err)
	})
	r.GET("/stores/:sid/online-orders/:id", func(c *gin.Context) {
		o, err := h.svc.Order(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"))
		apperr.Reply(c, http.StatusOK, o, err)
	})
	r.POST("/stores/:sid/online-orders/:id/status", func(c *gin.Context) {
		var in StatusInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		if !statuses[in.Status] {
			apperr.Write(c, apperr.Invalidf("status", "accepted, ready, dispatched, completed or cancelled"))
			return
		}
		o, err := h.svc.SetStatus(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"), in)
		apperr.Reply(c, http.StatusOK, o, err)
	})
}
