package business

import (
	"context"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
)

// Routes for the shared commerce pieces: tax rates, customers, shifts, PINs, audit and reports.

func bind[T any](c *gin.Context) (T, bool) {
	var in T
	if err := apperr.Bind(c, &in); err != nil {
		apperr.Write(c, err)
		return in, false
	}
	return in, true
}

// reportQuery reads businessId/storeId and from/to. Dates (YYYY-MM-DD) are local to the store, or to the
// business's first store; "to" is inclusive. RFC 3339 times are taken as they are.
func (h *Handlers) reportQuery(c *gin.Context) (ReportQuery, error) {
	rq := ReportQuery{BusinessID: c.Param("bid"), StoreID: c.Query("storeId")}
	if !apperr.IsUUID(rq.BusinessID) || (rq.StoreID != "" && !apperr.IsUUID(rq.StoreID)) {
		return rq, apperr.ErrNotFound
	}
	loc := h.svc.businessLocation(c.Request.Context(), rq.BusinessID, rq.StoreID)
	parse := func(field, v string, end bool) (time.Time, error) {
		if t, err := time.Parse(time.RFC3339, v); err == nil {
			return t, nil
		}
		d, err := time.ParseInLocation("2006-01-02", v, loc)
		if err != nil {
			return d, apperr.Invalidf(field, "a date (YYYY-MM-DD) or an RFC 3339 time")
		}
		if end {
			d = d.AddDate(0, 0, 1)
		}
		return d, nil
	}
	today := time.Now().In(loc).Format("2006-01-02")
	from, to := c.DefaultQuery("from", today), c.DefaultQuery("to", today)
	var err error
	if rq.From, err = parse("from", from, false); err != nil {
		return rq, err
	}
	rq.To, err = parse("to", to, true)
	return rq, err
}

func (s *Service) businessLocation(ctx context.Context, businessID, storeID string) *time.Location {
	var tz string
	err := s.pool.QueryRow(ctx, `SELECT timezone FROM stores WHERE business_id = $1 AND ($2 = '' OR id::text = $2)
		ORDER BY created_at LIMIT 1`, businessID, storeID).Scan(&tz)
	if err != nil {
		return time.UTC
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return time.UTC
	}
	return loc
}

func (h *Handlers) registerCommerce(r gin.IRoutes) {
	uid := func(c *gin.Context) string { return auth.UserFrom(c).ID }

	// Tax
	r.GET("/businesses/:bid/tax-rates", func(c *gin.Context) {
		rs, err := h.svc.TaxRates(c.Request.Context(), uid(c), c.Param("bid"))
		apperr.Reply(c, http.StatusOK, rs, err)
	})
	r.POST("/businesses/:bid/tax-rates", func(c *gin.Context) {
		in, ok := bind[RateInput](c)
		if ok {
			rt, err := h.svc.CreateTaxRate(c.Request.Context(), uid(c), c.Param("bid"), in)
			apperr.Reply(c, http.StatusCreated, rt, err)
		}
	})
	r.PUT("/businesses/:bid/tax-rates/:rid", func(c *gin.Context) {
		in, ok := bind[RateInput](c)
		if ok {
			rt, err := h.svc.UpdateTaxRate(c.Request.Context(), uid(c), c.Param("bid"), c.Param("rid"), in)
			apperr.Reply(c, http.StatusOK, rt, err)
		}
	})
	r.POST("/businesses/:bid/tax-rates/preset", func(c *gin.Context) {
		in, ok := bind[struct {
			Country string `json:"country"`
		}](c)
		if ok {
			rs, err := h.svc.ApplyPreset(c.Request.Context(), uid(c), c.Param("bid"), in.Country)
			apperr.Reply(c, http.StatusOK, rs, err)
		}
	})

	// Customers
	r.GET("/businesses/:bid/customers", func(c *gin.Context) {
		limit, offset := Paging(c)
		items, total, err := h.svc.Customers(c.Request.Context(), uid(c), c.Param("bid"), c.Query("q"), c.Query("due") == "true", limit, offset)
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	r.POST("/businesses/:bid/customers", func(c *gin.Context) {
		in, ok := bind[CustomerInput](c)
		if ok {
			cu, err := h.svc.CreateCustomer(c.Request.Context(), uid(c), c.Param("bid"), in)
			apperr.Reply(c, http.StatusCreated, cu, err)
		}
	})
	r.GET("/businesses/:bid/customers/:cid", func(c *gin.Context) {
		cu, err := h.svc.GetCustomer(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"))
		apperr.Reply(c, http.StatusOK, cu, err)
	})
	r.PUT("/businesses/:bid/customers/:cid", func(c *gin.Context) {
		in, ok := bind[CustomerInput](c)
		if ok {
			cu, err := h.svc.UpdateCustomer(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"), in)
			apperr.Reply(c, http.StatusOK, cu, err)
		}
	})
	r.GET("/businesses/:bid/customers/:cid/ledger", func(c *gin.Context) {
		limit, offset := Paging(c)
		l, err := h.svc.Ledger(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"), limit, offset)
		apperr.Reply(c, http.StatusOK, l, err)
	})
	r.POST("/businesses/:bid/customers/:cid/payments", func(c *gin.Context) {
		in, ok := bind[DuesInput](c)
		if ok {
			cu, err := h.svc.PayDues(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"), in)
			apperr.Reply(c, http.StatusCreated, cu, err)
		}
	})
	r.POST("/businesses/:bid/customers/:cid/adjustments", func(c *gin.Context) {
		in, ok := bind[AdjustInput](c)
		if ok {
			cu, err := h.svc.AdjustBalance(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"), in)
			apperr.Reply(c, http.StatusCreated, cu, err)
		}
	})

	// Suppliers
	r.GET("/businesses/:bid/suppliers", func(c *gin.Context) {
		limit, offset := Paging(c)
		items, total, err := h.svc.Suppliers(c.Request.Context(), uid(c), c.Param("bid"), c.Query("q"), limit, offset)
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	r.POST("/businesses/:bid/suppliers", func(c *gin.Context) {
		in, ok := bind[SupplierInput](c)
		if ok {
			su, err := h.svc.CreateSupplier(c.Request.Context(), uid(c), c.Param("bid"), in)
			apperr.Reply(c, http.StatusCreated, su, err)
		}
	})
	r.GET("/businesses/:bid/suppliers/:spid", func(c *gin.Context) {
		su, err := h.svc.GetSupplier(c.Request.Context(), uid(c), c.Param("bid"), c.Param("spid"))
		apperr.Reply(c, http.StatusOK, su, err)
	})
	r.PUT("/businesses/:bid/suppliers/:spid", func(c *gin.Context) {
		in, ok := bind[SupplierInput](c)
		if ok {
			su, err := h.svc.UpdateSupplier(c.Request.Context(), uid(c), c.Param("bid"), c.Param("spid"), in)
			apperr.Reply(c, http.StatusOK, su, err)
		}
	})
	r.GET("/businesses/:bid/suppliers/:spid/ledger", func(c *gin.Context) {
		limit, offset := Paging(c)
		l, err := h.svc.SupplierLedger(c.Request.Context(), uid(c), c.Param("bid"), c.Param("spid"), limit, offset)
		apperr.Reply(c, http.StatusOK, l, err)
	})
	r.POST("/businesses/:bid/suppliers/:spid/payments", func(c *gin.Context) {
		in, ok := bind[SupplierPaymentInput](c)
		if ok {
			su, err := h.svc.PaySupplier(c.Request.Context(), uid(c), c.Param("bid"), c.Param("spid"), in)
			apperr.Reply(c, http.StatusCreated, su, err)
		}
	})

	// Shifts
	r.GET("/stores/:sid/shifts", func(c *gin.Context) {
		limit, offset := Paging(c)
		l, err := h.svc.Shifts(c.Request.Context(), uid(c), c.Param("sid"), limit, offset)
		apperr.Reply(c, http.StatusOK, l, err)
	})
	r.GET("/stores/:sid/shifts/current", func(c *gin.Context) {
		sh, err := h.svc.CurrentShift(c.Request.Context(), uid(c), c.Param("sid"))
		if err != nil {
			apperr.Write(c, err)
			return
		}
		if sh == nil {
			c.JSON(http.StatusOK, nil) // null: no shift open
			return
		}
		r, err := h.svc.ShiftReport(c.Request.Context(), uid(c), c.Param("sid"), sh.ID)
		apperr.Reply(c, http.StatusOK, r, err)
	})
	r.POST("/stores/:sid/shifts", func(c *gin.Context) {
		in, ok := bind[OpenShiftInput](c)
		if ok {
			sh, err := h.svc.OpenShift(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, sh, err)
		}
	})
	r.GET("/stores/:sid/shifts/:shid", func(c *gin.Context) {
		rep, err := h.svc.ShiftReport(c.Request.Context(), uid(c), c.Param("sid"), c.Param("shid"))
		apperr.Reply(c, http.StatusOK, rep, err)
	})
	r.POST("/stores/:sid/shifts/:shid/cash", func(c *gin.Context) {
		in, ok := bind[CashInput](c)
		if ok {
			rep, err := h.svc.MoveCash(c.Request.Context(), uid(c), c.Param("sid"), c.Param("shid"), in)
			apperr.Reply(c, http.StatusOK, rep, err)
		}
	})
	r.POST("/stores/:sid/shifts/:shid/close", func(c *gin.Context) {
		in, ok := bind[CloseShiftInput](c)
		if ok {
			rep, err := h.svc.CloseShift(c.Request.Context(), uid(c), c.Param("sid"), c.Param("shid"), in)
			apperr.Reply(c, http.StatusOK, rep, err)
		}
	})

	// Approval PIN and audit
	r.GET("/businesses/:bid/pin", func(c *gin.Context) {
		if err := h.svc.canSee(c.Request.Context(), uid(c), c.Param("bid")); err != nil {
			apperr.Write(c, err)
			return
		}
		has, err := h.svc.HasPin(c.Request.Context(), uid(c), c.Param("bid"))
		apperr.Reply(c, http.StatusOK, gin.H{"hasPin": has}, err)
	})
	r.PUT("/businesses/:bid/pin", func(c *gin.Context) {
		in, ok := bind[struct {
			Pin string `json:"pin"`
		}](c)
		if ok {
			err := h.svc.SetPin(c.Request.Context(), uid(c), c.Param("bid"), in.Pin)
			apperr.Reply(c, http.StatusNoContent, nil, err)
		}
	})
	r.GET("/businesses/:bid/audit", func(c *gin.Context) {
		limit, offset := Paging(c)
		var from, to *time.Time
		if c.Query("from") != "" || c.Query("to") != "" {
			rq, err := h.reportQuery(c)
			if err != nil {
				apperr.Write(c, err)
				return
			}
			from, to = &rq.From, &rq.To
		}
		l, err := h.svc.AuditLog(c.Request.Context(), uid(c), c.Param("bid"), c.Query("storeId"), c.Query("action"), from, to, limit, offset)
		apperr.Reply(c, http.StatusOK, l, err)
	})

	// Reports across modules and stores
	r.GET("/businesses/:bid/reports/sales", func(c *gin.Context) {
		rq, err := h.reportQuery(c)
		if err != nil {
			apperr.Write(c, err)
			return
		}
		rep, err := h.svc.Sales(c.Request.Context(), uid(c), rq)
		apperr.Reply(c, http.StatusOK, rep, err)
	})
	r.GET("/businesses/:bid/reports/outlets", func(c *gin.Context) {
		rq, err := h.reportQuery(c)
		if err != nil {
			apperr.Write(c, err)
			return
		}
		rep, err := h.svc.Outlets(c.Request.Context(), uid(c), rq)
		apperr.Reply(c, http.StatusOK, rep, err)
	})
	r.GET("/businesses/:bid/reports/tax", func(c *gin.Context) {
		rq, err := h.reportQuery(c)
		if err != nil {
			apperr.Write(c, err)
			return
		}
		rep, err := h.svc.Tax(c.Request.Context(), uid(c), rq)
		apperr.Reply(c, http.StatusOK, rep, err)
	})
	r.GET("/businesses/:bid/reports/gstr1", func(c *gin.Context) {
		rq, err := h.reportQuery(c)
		if err != nil {
			apperr.Write(c, err)
			return
		}
		rep, err := h.svc.GSTR1(c.Request.Context(), uid(c), rq)
		if err == nil {
			c.Header("Content-Disposition", `attachment; filename="GSTR1_`+rep.Fp+`.json"`)
		}
		apperr.Reply(c, http.StatusOK, rep, err)
	})
	r.GET("/businesses/:bid/reports/documents.csv", func(c *gin.Context) {
		rq, err := h.reportQuery(c)
		if err != nil {
			apperr.Write(c, err)
			return
		}
		// Check access before streaming, so errors are still JSON.
		if _, _, err := h.svc.documents(c.Request.Context(), uid(c), ReportQuery{BusinessID: rq.BusinessID, StoreID: rq.StoreID,
			From: rq.From, To: rq.From.Add(time.Second)}); err != nil {
			apperr.Write(c, err)
			return
		}
		c.Header("Content-Type", "text/csv; charset=utf-8")
		c.Header("Content-Disposition", `attachment; filename="sales_`+c.DefaultQuery("from", "today")+`_`+c.DefaultQuery("to", "today")+`.csv"`)
		c.Status(http.StatusOK)
		if err := h.svc.DocumentsCSV(c.Request.Context(), uid(c), rq, c.Writer); err != nil {
			_ = c.Error(err)
		}
	})
}
