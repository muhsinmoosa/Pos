package purchasing

import (
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
)

type Handlers struct{ svc *Service }

func NewHandlers(svc *Service) *Handlers { return &Handlers{svc: svc} }

func bind[T any](c *gin.Context) (T, bool) {
	var in T
	if err := apperr.Bind(c, &in); err != nil {
		apperr.Write(c, err)
		return in, false
	}
	return in, true
}

// RegisterStore adds routes under /stores/:sid/retail.
func (h *Handlers) RegisterStore(r gin.IRoutes) {
	uid := func(c *gin.Context) string { return auth.UserFrom(c).ID }
	r.GET("/purchase-orders", func(c *gin.Context) {
		os, err := h.svc.PurchaseOrders(c.Request.Context(), uid(c), c.Param("sid"), c.Query("status"))
		apperr.Reply(c, http.StatusOK, os, err)
	})
	r.POST("/purchase-orders", func(c *gin.Context) {
		if in, ok := bind[POInput](c); ok {
			o, err := h.svc.SavePurchaseOrder(c.Request.Context(), uid(c), c.Param("sid"), "", in)
			apperr.Reply(c, http.StatusCreated, o, err)
		}
	})
	r.GET("/purchase-orders/:poid", func(c *gin.Context) {
		o, err := h.svc.GetPurchaseOrder(c.Request.Context(), uid(c), c.Param("sid"), c.Param("poid"))
		apperr.Reply(c, http.StatusOK, o, err)
	})
	r.PUT("/purchase-orders/:poid", func(c *gin.Context) {
		if in, ok := bind[POInput](c); ok {
			o, err := h.svc.SavePurchaseOrder(c.Request.Context(), uid(c), c.Param("sid"), c.Param("poid"), in)
			apperr.Reply(c, http.StatusOK, o, err)
		}
	})
	r.POST("/purchase-orders/:poid/status", func(c *gin.Context) {
		if in, ok := bind[struct {
			Status string `json:"status"`
		}](c); ok {
			o, err := h.svc.SetPOStatus(c.Request.Context(), uid(c), c.Param("sid"), c.Param("poid"), in.Status)
			apperr.Reply(c, http.StatusOK, o, err)
		}
	})

	r.GET("/grns", func(c *gin.Context) {
		gs, err := h.svc.GRNs(c.Request.Context(), uid(c), c.Param("sid"), c.Query("supplierId"))
		apperr.Reply(c, http.StatusOK, gs, err)
	})
	r.POST("/grns", func(c *gin.Context) {
		if in, ok := bind[GRNInput](c); ok {
			g, err := h.svc.Receive(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, g, err)
		}
	})
	r.GET("/grns/:gid", func(c *gin.Context) {
		g, err := h.svc.GetGRN(c.Request.Context(), uid(c), c.Param("sid"), c.Param("gid"))
		apperr.Reply(c, http.StatusOK, g, err)
	})

	r.GET("/purchase-returns", func(c *gin.Context) {
		rs, err := h.svc.PurchaseReturns(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, rs, err)
	})
	r.POST("/purchase-returns", func(c *gin.Context) {
		if in, ok := bind[ReturnInput](c); ok {
			rt, err := h.svc.Return(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, rt, err)
		}
	})
	r.GET("/purchase-returns/:rid", func(c *gin.Context) {
		rt, err := h.svc.GetPurchaseReturn(c.Request.Context(), uid(c), c.Param("sid"), c.Param("rid"))
		apperr.Reply(c, http.StatusOK, rt, err)
	})

	r.GET("/reorder", func(c *gin.Context) {
		days, _ := strconv.Atoi(c.Query("days"))
		cover, _ := strconv.Atoi(c.Query("coverDays"))
		sg, err := h.svc.Reorder(c.Request.Context(), uid(c), c.Param("sid"), ReorderQuery{Days: days, CoverDays: cover})
		apperr.Reply(c, http.StatusOK, sg, err)
	})
	r.POST("/reorder/draft", func(c *gin.Context) {
		if in, ok := bind[DraftInput](c); ok {
			o, err := h.svc.DraftFromSuggestions(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, o, err)
		}
	})
}
