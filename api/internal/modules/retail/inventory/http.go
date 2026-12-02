package inventory

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/business"
)

type Handlers struct{ svc *Service }

func NewHandlers(svc *Service) *Handlers { return &Handlers{svc: svc} }

// RegisterStore adds routes under /stores/:sid/retail.
func (h *Handlers) RegisterStore(r gin.IRoutes) {
	r.GET("/inventory", func(c *gin.Context) {
		limit, offset := business.Paging(c)
		items, total, err := h.svc.List(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"),
			ListQuery{Q: c.Query("q"), LowStock: c.Query("lowStock") == "true", Limit: limit, Offset: offset})
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	r.POST("/inventory/adjustments", func(c *gin.Context) {
		var in Adjustment
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		it, err := h.svc.Adjust(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), in)
		apperr.Reply(c, http.StatusOK, it, err)
	})
	r.PUT("/inventory/:pid", func(c *gin.Context) {
		var in Settings
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		it, err := h.svc.UpdateSettings(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), c.Param("pid"), in)
		apperr.Reply(c, http.StatusOK, it, err)
	})
	r.GET("/inventory/:pid/movements", func(c *gin.Context) {
		ms, err := h.svc.Movements(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), c.Param("pid"))
		apperr.Reply(c, http.StatusOK, ms, err)
	})
	r.GET("/batches", func(c *gin.Context) {
		bs, err := h.svc.Batches(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"),
			BatchQuery{ProductID: c.Query("productId"), Status: c.Query("status")})
		apperr.Reply(c, http.StatusOK, bs, err)
	})

	uid := func(c *gin.Context) string { return auth.UserFrom(c).ID }
	r.GET("/counts", func(c *gin.Context) {
		cs, err := h.svc.Counts(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, cs, err)
	})
	r.POST("/counts", func(c *gin.Context) {
		var in struct {
			Name string `json:"name"`
		}
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		ct, err := h.svc.OpenCount(c.Request.Context(), uid(c), c.Param("sid"), in.Name)
		apperr.Reply(c, http.StatusCreated, ct, err)
	})
	r.GET("/counts/:cid", func(c *gin.Context) {
		ct, err := h.svc.GetCount(c.Request.Context(), uid(c), c.Param("sid"), c.Param("cid"))
		apperr.Reply(c, http.StatusOK, ct, err)
	})
	r.POST("/counts/:cid/items", func(c *gin.Context) {
		var in CountInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		l, err := h.svc.CountItem(c.Request.Context(), uid(c), c.Param("sid"), c.Param("cid"), in)
		apperr.Reply(c, http.StatusOK, l, err)
	})
	r.POST("/counts/:cid/apply", func(c *gin.Context) {
		ct, err := h.svc.ApplyCount(c.Request.Context(), uid(c), c.Param("sid"), c.Param("cid"))
		apperr.Reply(c, http.StatusOK, ct, err)
	})
	r.POST("/counts/:cid/cancel", func(c *gin.Context) {
		ct, err := h.svc.CancelCount(c.Request.Context(), uid(c), c.Param("sid"), c.Param("cid"))
		apperr.Reply(c, http.StatusOK, ct, err)
	})

	r.GET("/transfers", func(c *gin.Context) {
		ts, err := h.svc.Transfers(c.Request.Context(), uid(c), c.Param("sid"), c.Query("direction"))
		apperr.Reply(c, http.StatusOK, ts, err)
	})
	r.POST("/transfers", func(c *gin.Context) {
		var in TransferInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		t, err := h.svc.SendTransfer(c.Request.Context(), uid(c), c.Param("sid"), in)
		apperr.Reply(c, http.StatusCreated, t, err)
	})
	r.GET("/transfers/:tid", func(c *gin.Context) {
		t, err := h.svc.GetTransfer(c.Request.Context(), uid(c), c.Param("sid"), c.Param("tid"))
		apperr.Reply(c, http.StatusOK, t, err)
	})
	r.POST("/transfers/:tid/receive", func(c *gin.Context) {
		var in ReceiveInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		t, err := h.svc.ReceiveTransfer(c.Request.Context(), uid(c), c.Param("sid"), c.Param("tid"), in)
		apperr.Reply(c, http.StatusOK, t, err)
	})
	r.POST("/transfers/:tid/cancel", func(c *gin.Context) {
		t, err := h.svc.CancelTransfer(c.Request.Context(), uid(c), c.Param("sid"), c.Param("tid"))
		apperr.Reply(c, http.StatusOK, t, err)
	})
}
