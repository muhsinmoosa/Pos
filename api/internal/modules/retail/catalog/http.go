package catalog

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/business"
)

type Handlers struct{ svc *Service }

func NewHandlers(svc *Service) *Handlers { return &Handlers{svc: svc} }

func listQuery(c *gin.Context) ListQuery {
	limit, offset := business.Paging(c)
	q := ListQuery{Q: c.Query("q"), Barcode: c.Query("barcode"), CategoryID: c.Query("categoryId"), Limit: limit, Offset: offset}
	switch c.Query("active") {
	case "true":
		t := true
		q.Active = &t
	case "false":
		f := false
		q.Active = &f
	}
	return q
}

// RegisterBusiness adds routes under /businesses/:bid/retail.
func (h *Handlers) RegisterBusiness(r gin.IRoutes) {
	r.GET("/categories", func(c *gin.Context) {
		cs, err := h.svc.Categories(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"))
		apperr.Reply(c, http.StatusOK, cs, err)
	})
	type catIn struct {
		Name string `json:"name"`
	}
	r.POST("/categories", func(c *gin.Context) {
		var in catIn
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		cat, err := h.svc.SaveCategory(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), "", in.Name)
		apperr.Reply(c, http.StatusCreated, cat, err)
	})
	r.PUT("/categories/:cid", func(c *gin.Context) {
		var in catIn
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		cat, err := h.svc.SaveCategory(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("cid"), in.Name)
		apperr.Reply(c, http.StatusOK, cat, err)
	})
	r.DELETE("/categories/:cid", func(c *gin.Context) {
		err := h.svc.DeleteCategory(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("cid"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})

	r.GET("/products", func(c *gin.Context) {
		items, total, err := h.svc.ListProducts(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), listQuery(c))
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	r.POST("/products", func(c *gin.Context) {
		var in ProductInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		p, err := h.svc.CreateProduct(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), in)
		apperr.Reply(c, http.StatusCreated, p, err)
	})
	r.GET("/products/:pid", func(c *gin.Context) {
		p, err := h.svc.GetProduct(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("pid"))
		apperr.Reply(c, http.StatusOK, p, err)
	})
	r.PUT("/products/:pid", func(c *gin.Context) {
		var in ProductInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		p, err := h.svc.UpdateProduct(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("pid"), in)
		apperr.Reply(c, http.StatusOK, p, err)
	})
	r.DELETE("/products/:pid", func(c *gin.Context) {
		err := h.svc.ArchiveProduct(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("pid"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})

}

// RegisterStore adds routes under /stores/:sid/retail.
func (h *Handlers) RegisterStore(r gin.IRoutes) {
	r.GET("/catalog", func(c *gin.Context) {
		var since *time.Time
		if v := c.Query("updatedSince"); v != "" {
			t, err := time.Parse(time.RFC3339Nano, v)
			if err != nil {
				apperr.Write(c, apperr.Invalidf("updatedSince", "RFC 3339 time"))
				return
			}
			since = &t
		}
		q := listQuery(c)
		if c.Query("limit") == "" {
			q.Limit = 200
		}
		items, total, err := h.svc.StoreCatalog(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), q, since)
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
}
