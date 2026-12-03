package catalog

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/settings"
)

type Handlers struct{ svc *Service }

func NewHandlers(svc *Service) *Handlers { return &Handlers{svc: svc} }

func listQuery(c *gin.Context) ListQuery {
	limit, offset := business.Paging(c)
	q := ListQuery{Q: c.Query("q"), Barcode: c.Query("barcode"), CategoryID: c.Query("categoryId"), ParentID: c.Query("parentId"),
		Limit: limit, Offset: offset}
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

	r.GET("/settings", func(c *gin.Context) {
		st, err := h.svc.Settings(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"))
		apperr.Reply(c, http.StatusOK, st, err)
	})
	r.PUT("/settings", func(c *gin.Context) {
		var in settings.Settings
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		st, err := h.svc.SaveSettings(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), in)
		apperr.Reply(c, http.StatusOK, st, err)
	})

	r.GET("/chain", func(c *gin.Context) {
		v, err := h.svc.ChainPolicy(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	r.PUT("/chain", func(c *gin.Context) {
		var in ChainPolicy
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		v, err := h.svc.SaveChainPolicy(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), in)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	r.GET("/price-zones", func(c *gin.Context) {
		v, err := h.svc.PriceZones(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	saveZone := func(c *gin.Context, id string, status int) {
		var in PriceZone
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		v, err := h.svc.SavePriceZone(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), id, in)
		apperr.Reply(c, status, v, err)
	}
	r.POST("/price-zones", func(c *gin.Context) { saveZone(c, "", http.StatusCreated) })
	r.PUT("/price-zones/:zid", func(c *gin.Context) { saveZone(c, c.Param("zid"), http.StatusOK) })
	r.DELETE("/price-zones/:zid", func(c *gin.Context) {
		err := h.svc.DeletePriceZone(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("zid"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})

	r.GET("/promotions", func(c *gin.Context) {
		ps, err := h.svc.Promotions(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"))
		apperr.Reply(c, http.StatusOK, ps, err)
	})
	savePromo := func(c *gin.Context, id string, status int) {
		var in Promotion
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		p, err := h.svc.SavePromotion(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), id, in)
		apperr.Reply(c, status, p, err)
	}
	r.POST("/promotions", func(c *gin.Context) { savePromo(c, "", http.StatusCreated) })
	r.PUT("/promotions/:prid", func(c *gin.Context) { savePromo(c, c.Param("prid"), http.StatusOK) })
	r.DELETE("/promotions/:prid", func(c *gin.Context) {
		err := h.svc.DeletePromotion(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("prid"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})

	r.GET("/price-lists", func(c *gin.Context) {
		ls, err := h.svc.PriceLists(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"))
		apperr.Reply(c, http.StatusOK, ls, err)
	})
	saveList := func(c *gin.Context, id string, status int) {
		var in PriceListInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		l, err := h.svc.SavePriceList(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), id, in)
		apperr.Reply(c, status, l, err)
	}
	r.POST("/price-lists", func(c *gin.Context) { saveList(c, "", http.StatusCreated) })
	r.PUT("/price-lists/:plid", func(c *gin.Context) { saveList(c, c.Param("plid"), http.StatusOK) })
	r.DELETE("/price-lists/:plid", func(c *gin.Context) {
		err := h.svc.DeletePriceList(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("plid"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})
	type listRef struct {
		PriceListID *string `json:"priceListId"`
	}
	r.GET("/customers/:cid/price-list", func(c *gin.Context) {
		id, err := h.svc.CustomerPriceList(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("cid"))
		apperr.Reply(c, http.StatusOK, listRef{id}, err)
	})
	r.PUT("/customers/:cid/price-list", func(c *gin.Context) {
		var in listRef
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		err := h.svc.SetCustomerPriceList(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("cid"), in.PriceListID)
		apperr.Reply(c, http.StatusOK, listRef{emptyNil(in.PriceListID)}, err)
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
	r.GET("/chain", func(c *gin.Context) {
		v, err := h.svc.StoreChain(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	r.GET("/promotions", func(c *gin.Context) {
		v, err := h.svc.StorePromotionList(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	savePromo := func(c *gin.Context, id string, status int) {
		var in Promotion
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		v, err := h.svc.SaveStorePromotion(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), id, in)
		apperr.Reply(c, status, v, err)
	}
	r.POST("/promotions", func(c *gin.Context) { savePromo(c, "", http.StatusCreated) })
	r.PUT("/promotions/:prid", func(c *gin.Context) { savePromo(c, c.Param("prid"), http.StatusOK) })
	r.DELETE("/promotions/:prid", func(c *gin.Context) {
		err := h.svc.DeleteStorePromotion(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), c.Param("prid"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})
	r.GET("/scan", func(c *gin.Context) {
		res, err := h.svc.Scan(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), c.Query("code"))
		apperr.Reply(c, http.StatusOK, res, err)
	})
}
