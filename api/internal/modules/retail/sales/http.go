package sales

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

// parseTime takes an RFC 3339 time, or a date (kept as text: the service reads it in the store's time zone).
func parseTime(field, v string) (*time.Time, string, error) {
	if v == "" {
		return nil, "", nil
	}
	if t, err := time.Parse(time.RFC3339Nano, v); err == nil {
		return &t, "", nil
	}
	if _, err := time.Parse("2006-01-02", v); err == nil {
		return nil, v, nil
	}
	return nil, "", apperr.Invalidf(field, "RFC 3339 time or YYYY-MM-DD")
}

// RegisterStore adds routes under /stores/:sid/retail.
func (h *Handlers) RegisterStore(r gin.IRoutes) {
	r.POST("/sales", func(c *gin.Context) {
		var in Input
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		sale, created, err := h.svc.Create(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), in)
		status := http.StatusCreated
		if !created {
			status = http.StatusOK
		}
		apperr.Reply(c, status, sale, err)
	})
	r.GET("/sales", func(c *gin.Context) {
		from, fromDate, err := parseTime("from", c.Query("from"))
		if err != nil {
			apperr.Write(c, err)
			return
		}
		to, toDate, err := parseTime("to", c.Query("to"))
		if err != nil {
			apperr.Write(c, err)
			return
		}
		limit, offset := business.Paging(c)
		items, total, err := h.svc.List(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"),
			ListQuery{From: from, To: to, FromDate: fromDate, ToDate: toDate, Q: c.Query("q"), CustomerID: c.Query("customerId"),
				Limit: limit, Offset: offset})
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	r.POST("/sales/quote", func(c *gin.Context) {
		var in Input
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		sale, err := h.svc.Quote(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), in)
		apperr.Reply(c, http.StatusOK, sale, err)
	})
	r.POST("/exchanges", func(c *gin.Context) {
		var in ExchangeInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		ex, err := h.svc.Exchange(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), in)
		apperr.Reply(c, http.StatusCreated, ex, err)
	})
	r.GET("/held-bills", func(c *gin.Context) {
		hs, err := h.svc.HeldBills(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"))
		apperr.Reply(c, http.StatusOK, hs, err)
	})
	r.POST("/held-bills", func(c *gin.Context) {
		var in HoldInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		hb, err := h.svc.Hold(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), in)
		apperr.Reply(c, http.StatusCreated, hb, err)
	})
	r.POST("/held-bills/:hid/recall", func(c *gin.Context) {
		hb, err := h.svc.Recall(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), c.Param("hid"))
		apperr.Reply(c, http.StatusOK, hb, err)
	})
	r.GET("/sales/:id", func(c *gin.Context) {
		sale, err := h.svc.Get(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), c.Param("id"))
		apperr.Reply(c, http.StatusOK, sale, err)
	})
	r.POST("/sales/:id/refunds", func(c *gin.Context) {
		var in RefundInput
		if err := apperr.Bind(c, &in); err != nil {
			apperr.Write(c, err)
			return
		}
		ref, err := h.svc.Refund(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), c.Param("id"), in)
		apperr.Reply(c, http.StatusCreated, ref, err)
	})
	r.GET("/reports/daily", func(c *gin.Context) {
		rep, err := h.svc.Daily(c.Request.Context(), auth.UserFrom(c).ID, c.Param("sid"), c.Query("date"))
		apperr.Reply(c, http.StatusOK, rep, err)
	})
}
