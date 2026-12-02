package business

import (
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

type Handlers struct {
	svc   *Service
	authz authz.Checker
}

func NewHandlers(svc *Service, a authz.Checker) *Handlers { return &Handlers{svc: svc, authz: a} }

func (h *Handlers) RegisterPublic(r gin.IRoutes) {
	reg := h.svc.Registry()
	r.GET("/public/plans", func(c *gin.Context) { c.JSON(http.StatusOK, reg.Plans()) })
	r.GET("/public/tax-presets", func(c *gin.Context) { c.JSON(http.StatusOK, tax.Presets()) })
	// Every module this API offers, with its roles and limits, plus the core's (id "core").
	r.GET("/public/modules", func(c *gin.Context) {
		core := module.Info{ID: "core", Name: "Core", Description: "Businesses, locations and staff",
			Roles: module.CoreRoles, Limits: module.CoreLimits}
		c.JSON(http.StatusOK, append([]module.Info{core}, reg.Infos()...))
	})
}

// Paging reads limit (1–200, default 50) and offset.
func Paging(c *gin.Context) (int, int) {
	limit, _ := strconv.Atoi(c.Query("limit"))
	offset, _ := strconv.Atoi(c.Query("offset"))
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	if offset < 0 {
		offset = 0
	}
	return limit, offset
}

func (h *Handlers) RegisterAuthed(r gin.IRoutes) {
	h.registerCommerce(r)
	h.registerGrowth(r)
	r.GET("/me", func(c *gin.Context) {
		u := auth.UserFrom(c)
		ctx := c.Request.Context()
		bs, err := h.svc.Mine(ctx, u.ID)
		if err != nil {
			apperr.Write(c, err)
			return
		}
		stores, err := h.svc.MyStores(ctx, u.ID)
		if err != nil {
			apperr.Write(c, err)
			return
		}
		admin, err := h.authz.Check(ctx, authz.User(u.ID), string(authz.CanViewBusinesses), authz.PlatformObject)
		if err != nil {
			apperr.Write(c, err)
			return
		}
		c.JSON(http.StatusOK, gin.H{"user": u, "businesses": bs, "stores": stores, "isPlatformAdmin": admin})
	})

	r.POST("/businesses", func(c *gin.Context) {
		var in CreateInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		b, err := h.svc.Create(c.Request.Context(), auth.UserFrom(c).ID, in)
		apperr.Reply(c, http.StatusCreated, b, err)
	})
	r.GET("/businesses/:bid", func(c *gin.Context) {
		b, err := h.svc.Get(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"))
		apperr.Reply(c, http.StatusOK, b, err)
	})
	r.PUT("/businesses/:bid", func(c *gin.Context) {
		var in UpdateInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		b, err := h.svc.Update(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), in)
		apperr.Reply(c, http.StatusOK, b, err)
	})

	// Modules
	r.PUT("/businesses/:bid/modules/:module", func(c *gin.Context) {
		b, err := h.svc.EnableModule(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("module"))
		apperr.Reply(c, http.StatusOK, b, err)
	})
	r.DELETE("/businesses/:bid/modules/:module", func(c *gin.Context) {
		b, err := h.svc.DisableModule(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("module"))
		apperr.Reply(c, http.StatusOK, b, err)
	})

	// Stores
	r.GET("/businesses/:bid/stores", func(c *gin.Context) {
		st, err := h.svc.ListStores(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"))
		apperr.Reply(c, http.StatusOK, st, err)
	})
	r.POST("/businesses/:bid/stores", func(c *gin.Context) {
		var in StoreInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		st, err := h.svc.CreateStore(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), in)
		apperr.Reply(c, http.StatusCreated, st, err)
	})
	r.GET("/stores/:sid", func(c *gin.Context) {
		st, err := h.svc.GetStore(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"))
		apperr.Reply(c, http.StatusOK, st, err)
	})
	r.PUT("/stores/:sid", func(c *gin.Context) {
		var in StoreInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		st, err := h.svc.UpdateStore(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), in)
		apperr.Reply(c, http.StatusOK, st, err)
	})

	// Staff
	type addMember struct {
		Email string `json:"email"`
		Role  string `json:"role"`
	}
	r.GET("/businesses/:bid/members", func(c *gin.Context) {
		m, err := h.svc.BusinessMembers(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"))
		apperr.Reply(c, http.StatusOK, m, err)
	})
	r.POST("/businesses/:bid/members", func(c *gin.Context) {
		var in addMember
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		m, err := h.svc.AddBusinessMember(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), in.Email, in.Role)
		apperr.Reply(c, http.StatusCreated, m, err)
	})
	r.DELETE("/businesses/:bid/members/:uid", func(c *gin.Context) {
		err := h.svc.RemoveBusinessMember(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), c.Param("uid"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})
	r.GET("/stores/:sid/members", func(c *gin.Context) {
		m, err := h.svc.StoreMembers(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"))
		apperr.Reply(c, http.StatusOK, m, err)
	})
	r.POST("/stores/:sid/members", func(c *gin.Context) {
		var in addMember
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		m, err := h.svc.AddStoreMember(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), in.Email, in.Role)
		apperr.Reply(c, http.StatusCreated, m, err)
	})
	// ?role=cashier takes one role away; without it the person leaves the store.
	r.DELETE("/stores/:sid/members/:uid", func(c *gin.Context) {
		err := h.svc.RemoveStoreMember(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), c.Param("uid"), c.Query("role"))
		apperr.Reply(c, http.StatusNoContent, nil, err)
	})

	// Platform operators
	r.GET("/platform/businesses", func(c *gin.Context) {
		limit, offset := Paging(c)
		items, total, err := h.svc.Search(c.Request.Context(), auth.UserFrom(c).ID, c.Query("q"), limit, offset)
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	r.PUT("/platform/businesses/:bid/plan", func(c *gin.Context) {
		var in struct {
			Plan string `json:"plan"`
		}
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		b, err := h.svc.SetPlan(c.Request.Context(), auth.UserFrom(c).ID, c.Param("bid"), in.Plan)
		apperr.Reply(c, http.StatusOK, b, err)
	})
}
