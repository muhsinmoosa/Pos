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
}
