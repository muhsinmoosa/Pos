package restaurant

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

type handlers struct{ svc *Service }

func bind(c *gin.Context, v any) bool {
	if err := apperr.Bind(c, v); err != nil {
		apperr.Write(c, err)
		return false
	}
	return true
}

func (h *handlers) register(r module.Routes) {
	s := h.svc
	uid := func(c *gin.Context) string { return auth.UserFrom(c).ID }

	// /businesses/:bid/restaurant — the menu, recipes and ingredients (business-wide).
	b := r.Business
	b.GET("/categories", func(c *gin.Context) {
		v, err := s.Categories(c.Request.Context(), uid(c), c.Param("bid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	b.POST("/categories", func(c *gin.Context) {
		var in Category
		if bind(c, &in) {
			v, err := s.SaveCategory(c.Request.Context(), uid(c), c.Param("bid"), "", in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	b.PUT("/categories/:cid", func(c *gin.Context) {
		var in Category
		if bind(c, &in) {
			v, err := s.SaveCategory(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	b.DELETE("/categories/:cid", func(c *gin.Context) {
		apperr.Reply(c, http.StatusNoContent, nil, s.DeleteCategory(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid")))
	})
	b.GET("/items", func(c *gin.Context) {
		v, err := s.Items(c.Request.Context(), uid(c), c.Param("bid"), c.Query("active") == "true")
		apperr.Reply(c, http.StatusOK, v, err)
	})
	b.POST("/items", func(c *gin.Context) {
		var in ItemInput
		if bind(c, &in) {
			v, err := s.SaveItem(c.Request.Context(), uid(c), c.Param("bid"), "", in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	b.PUT("/items/:iid", func(c *gin.Context) {
		var in ItemInput
		if bind(c, &in) {
			v, err := s.SaveItem(c.Request.Context(), uid(c), c.Param("bid"), c.Param("iid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	b.DELETE("/items/:iid", func(c *gin.Context) {
		apperr.Reply(c, http.StatusNoContent, nil, s.ArchiveItem(c.Request.Context(), uid(c), c.Param("bid"), c.Param("iid")))
	})
	b.GET("/ingredients", func(c *gin.Context) {
		v, err := s.Ingredients(c.Request.Context(), uid(c), c.Param("bid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	b.POST("/ingredients", func(c *gin.Context) {
		var in Ingredient
		if bind(c, &in) {
			v, err := s.SaveIngredient(c.Request.Context(), uid(c), c.Param("bid"), "", in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	b.PUT("/ingredients/:gid", func(c *gin.Context) {
		var in Ingredient
		if bind(c, &in) {
			v, err := s.SaveIngredient(c.Request.Context(), uid(c), c.Param("bid"), c.Param("gid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	b.DELETE("/ingredients/:gid", func(c *gin.Context) {
		apperr.Reply(c, http.StatusNoContent, nil, s.ArchiveIngredient(c.Request.Context(), uid(c), c.Param("bid"), c.Param("gid")))
	})

	// /stores/:sid/restaurant — one outlet.
	p := r.Store
	p.GET("/menu", func(c *gin.Context) {
		v, err := s.OutletMenu(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.PUT("/menu/:iid", func(c *gin.Context) {
		var in OutletInput
		if bind(c, &in) {
			v, err := s.SetOutletItem(c.Request.Context(), uid(c), c.Param("sid"), c.Param("iid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.GET("/tables", func(c *gin.Context) {
		v, err := s.Tables(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/tables", func(c *gin.Context) {
		var in Table
		if bind(c, &in) {
			v, err := s.SaveTable(c.Request.Context(), uid(c), c.Param("sid"), "", in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.PUT("/tables/:tid", func(c *gin.Context) {
		var in Table
		if bind(c, &in) {
			v, err := s.SaveTable(c.Request.Context(), uid(c), c.Param("sid"), c.Param("tid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.GET("/floor", func(c *gin.Context) {
		v, err := s.Floor(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})

	p.GET("/orders", func(c *gin.Context) {
		limit, offset := business.Paging(c)
		items, total, err := s.Orders(c.Request.Context(), uid(c), c.Param("sid"), OrderQuery{Status: c.Query("status"),
			Type: c.Query("type"), Date: c.Query("date"), Q: c.Query("q"), Limit: limit, Offset: offset})
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	p.POST("/orders", func(c *gin.Context) {
		var in OrderInput
		if bind(c, &in) {
			v, err := s.CreateOrder(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.GET("/orders/:oid", func(c *gin.Context) {
		v, err := s.Order(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/orders/:oid/lines", func(c *gin.Context) {
		var in struct {
			Lines []LineInput `json:"lines"`
		}
		if bind(c, &in) {
			v, err := s.AddLines(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in.Lines)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/orders/:oid/lines/:lid/void", func(c *gin.Context) {
		var in struct {
			Reason string `json:"reason"`
		}
		_ = c.ShouldBindJSON(&in)
		v, err := s.VoidLine(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), c.Param("lid"), in.Reason)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/orders/:oid/kot", func(c *gin.Context) {
		v, err := s.SendKOT(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/orders/:oid/move", func(c *gin.Context) {
		var in struct {
			TableID string `json:"tableId"`
		}
		if bind(c, &in) {
			v, err := s.MoveTable(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in.TableID)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/orders/:oid/bill", func(c *gin.Context) {
		var in struct {
			DiscountBps int `json:"discountBps"`
		}
		_ = c.ShouldBindJSON(&in)
		v, err := s.Bill(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in.DiscountBps)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/orders/:oid/reopen", func(c *gin.Context) {
		v, err := s.Reopen(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/orders/:oid/payments", func(c *gin.Context) {
		var in PaymentInput
		if bind(c, &in) {
			v, err := s.Pay(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.POST("/orders/:oid/cancel", func(c *gin.Context) {
		var in struct {
			Reason string `json:"reason"`
		}
		_ = c.ShouldBindJSON(&in)
		v, err := s.Cancel(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in.Reason)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	// Online orders: accept / ready / dispatched / completed / cancelled (the platform is told).
	p.POST("/orders/:oid/online-status", func(c *gin.Context) {
		var in OnlineStatusInput
		if bind(c, &in) {
			v, err := s.SetOnlineStatus(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})

	p.GET("/kots", func(c *gin.Context) {
		v, err := s.KOTs(c.Request.Context(), uid(c), c.Param("sid"), c.Query("status"), c.Query("station"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.PUT("/kots/:kid/status", func(c *gin.Context) {
		var in struct {
			Status string `json:"status"`
		}
		if bind(c, &in) {
			v, err := s.SetKOTStatus(c.Request.Context(), uid(c), c.Param("sid"), c.Param("kid"), in.Status)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})

	p.GET("/stock", func(c *gin.Context) {
		v, err := s.Stock(c.Request.Context(), uid(c), c.Param("sid"), c.Query("low") == "true")
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/stock/adjustments", func(c *gin.Context) {
		var in Adjustment
		if bind(c, &in) {
			v, err := s.Adjust(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.GET("/stock/:gid/movements", func(c *gin.Context) {
		v, err := s.Movements(c.Request.Context(), uid(c), c.Param("sid"), c.Param("gid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.GET("/reports/daily", func(c *gin.Context) {
		v, err := s.Daily(c.Request.Context(), uid(c), c.Param("sid"), c.Query("date"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
}
