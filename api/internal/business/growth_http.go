package business

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/business/einvoice"
)

// Routes for the growth features: settings, loyalty points, vouchers, messages, offers, dashboard alerts,
// e-invoices, accounting export and payments by UPI QR or card terminal.
func (h *Handlers) registerGrowth(r gin.IRoutes) {
	uid := func(c *gin.Context) string { return auth.UserFrom(c).ID }

	// Settings
	r.GET("/businesses/:bid/settings", func(c *gin.Context) {
		g, err := h.svc.GrowthSettings(c.Request.Context(), uid(c), c.Param("bid"))
		apperr.Reply(c, http.StatusOK, g, err)
	})
	r.PUT("/businesses/:bid/settings/:section", func(c *gin.Context) {
		raw, ok := bind[json.RawMessage](c)
		if ok {
			g, err := h.svc.UpdateGrowthSettings(c.Request.Context(), uid(c), c.Param("bid"), c.Param("section"), raw)
			apperr.Reply(c, http.StatusOK, g, err)
		}
	})

	// Loyalty points
	r.GET("/businesses/:bid/customers/:cid/points", func(c *gin.Context) {
		limit, offset := Paging(c)
		bal, l, err := h.svc.Points(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"), limit, offset)
		apperr.Reply(c, http.StatusOK, gin.H{"points": bal, "entries": l}, err)
	})
	r.POST("/businesses/:bid/customers/:cid/points/adjustments", func(c *gin.Context) {
		in, ok := bind[struct {
			Points int64  `json:"points"`
			Note   string `json:"note"`
		}](c)
		if ok {
			bal, err := h.svc.AdjustPoints(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"), in.Points, in.Note)
			apperr.Reply(c, http.StatusCreated, gin.H{"points": bal}, err)
		}
	})

	// Vouchers
	r.GET("/businesses/:bid/vouchers", func(c *gin.Context) {
		limit, offset := Paging(c)
		l, err := h.svc.Vouchers(c.Request.Context(), uid(c), c.Param("bid"), c.Query("q"), c.Query("active") == "true", limit, offset)
		apperr.Reply(c, http.StatusOK, l, err)
	})
	r.POST("/businesses/:bid/vouchers", func(c *gin.Context) {
		in, ok := bind[IssueVoucherInput](c)
		if ok {
			v, err := h.svc.IssueVoucher(c.Request.Context(), uid(c), c.Param("bid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	r.GET("/businesses/:bid/vouchers/:code", func(c *gin.Context) {
		v, err := h.svc.VoucherByCode(c.Request.Context(), uid(c), c.Param("bid"), c.Param("code"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	r.POST("/businesses/:bid/vouchers/:code/void", func(c *gin.Context) {
		in, ok := bind[struct {
			Reason string `json:"reason"`
		}](c)
		if ok {
			v, err := h.svc.VoidVoucher(c.Request.Context(), uid(c), c.Param("bid"), c.Param("code"), in.Reason)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})

	// Messages
	r.GET("/businesses/:bid/message-templates", func(c *gin.Context) {
		l, err := h.svc.MessageTemplates(c.Request.Context(), uid(c), c.Param("bid"))
		apperr.Reply(c, http.StatusOK, l, err)
	})
	r.PUT("/businesses/:bid/message-templates/:key/:channel", func(c *gin.Context) {
		in, ok := bind[TemplateInput](c)
		if ok {
			t, err := h.svc.SaveMessageTemplate(c.Request.Context(), uid(c), c.Param("bid"), c.Param("key"), c.Param("channel"), in)
			apperr.Reply(c, http.StatusOK, t, err)
		}
	})
	r.GET("/businesses/:bid/messages", func(c *gin.Context) {
		limit, offset := Paging(c)
		l, err := h.svc.Messages(c.Request.Context(), uid(c), c.Param("bid"), c.Query("status"), limit, offset)
		apperr.Reply(c, http.StatusOK, l, err)
	})
	r.POST("/businesses/:bid/customers/:cid/messages/dues", func(c *gin.Context) {
		m, err := h.svc.SendDuesReminder(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"))
		apperr.Reply(c, http.StatusCreated, m, err)
	})
	r.POST("/stores/:sid/messages/receipt", func(c *gin.Context) {
		in, ok := bind[ReceiptMessage](c)
		if ok {
			m, err := h.svc.SendReceiptHTTP(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, m, err)
		}
	})

	// Offers (campaigns)
	r.POST("/businesses/:bid/campaigns/preview", func(c *gin.Context) {
		in, ok := bind[CampaignInput](c)
		if ok {
			p, err := h.svc.PreviewCampaign(c.Request.Context(), uid(c), c.Param("bid"), in)
			apperr.Reply(c, http.StatusOK, p, err)
		}
	})
	r.POST("/businesses/:bid/campaigns", func(c *gin.Context) {
		in, ok := bind[CampaignInput](c)
		if ok {
			k, created, err := h.svc.CreateCampaign(c.Request.Context(), uid(c), c.Param("bid"), in)
			apperr.Reply(c, map[bool]int{true: http.StatusCreated, false: http.StatusOK}[created], k, err)
		}
	})
	r.GET("/businesses/:bid/campaigns", func(c *gin.Context) {
		limit, offset := Paging(c)
		l, err := h.svc.Campaigns(c.Request.Context(), uid(c), c.Param("bid"), limit, offset)
		apperr.Reply(c, http.StatusOK, l, err)
	})
	r.GET("/businesses/:bid/campaigns/:cid", func(c *gin.Context) {
		k, err := h.svc.GetCampaign(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"))
		apperr.Reply(c, http.StatusOK, k, err)
	})
	r.POST("/businesses/:bid/campaigns/:cid/cancel", func(c *gin.Context) {
		k, err := h.svc.CancelCampaign(c.Request.Context(), uid(c), c.Param("bid"), c.Param("cid"))
		apperr.Reply(c, http.StatusOK, k, err)
	})

	// Dashboard alerts
	r.GET("/businesses/:bid/alerts", func(c *gin.Context) {
		l, err := h.svc.Alerts(c.Request.Context(), uid(c), c.Param("bid"), c.Query("storeId"))
		apperr.Reply(c, http.StatusOK, l, err)
	})

	// E-invoices
	r.POST("/stores/:sid/einvoices", func(c *gin.Context) {
		in, ok := bind[EInvoiceInput](c)
		if ok {
			e, err := h.svc.CreateEInvoice(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, e, err)
		}
	})
	r.GET("/businesses/:bid/einvoices", func(c *gin.Context) {
		limit, offset := Paging(c)
		l, err := h.svc.EInvoices(c.Request.Context(), uid(c), c.Param("bid"), c.Query("module"), c.Query("documentId"), c.Query("status"), limit, offset)
		apperr.Reply(c, http.StatusOK, l, err)
	})
	einvoiceID := func(c *gin.Context) (int64, bool) {
		id, err := strconv.ParseInt(c.Param("eid"), 10, 64)
		if err != nil {
			apperr.Write(c, apperr.ErrNotFound)
		}
		return id, err == nil
	}
	r.POST("/businesses/:bid/einvoices/:eid/cancel", func(c *gin.Context) {
		in, ok := bind[struct {
			Reason string `json:"reason"`
		}](c)
		if id, okID := einvoiceID(c); ok && okID {
			e, err := h.svc.CancelEInvoice(c.Request.Context(), uid(c), c.Param("bid"), id, in.Reason)
			apperr.Reply(c, http.StatusOK, e, err)
		}
	})
	r.POST("/businesses/:bid/einvoices/:eid/eway-bill", func(c *gin.Context) {
		in, ok := bind[einvoice.EWayInput](c)
		if id, okID := einvoiceID(c); ok && okID {
			e, err := h.svc.EWayBill(c.Request.Context(), uid(c), c.Param("bid"), id, in)
			apperr.Reply(c, http.StatusOK, e, err)
		}
	})

	// Accounting export
	export := func(name, contentType string, write func(c *gin.Context, rq ReportQuery) error) gin.HandlerFunc {
		return func(c *gin.Context) {
			rq, err := h.reportQuery(c)
			if err != nil {
				apperr.Write(c, err)
				return
			}
			if _, _, err := h.svc.documents(c.Request.Context(), uid(c), ReportQuery{BusinessID: rq.BusinessID, StoreID: rq.StoreID,
				From: rq.From, To: rq.From.Add(time.Second)}); err != nil {
				apperr.Write(c, err)
				return
			}
			c.Header("Content-Type", contentType)
			c.Header("Content-Disposition", `attachment; filename="`+name+`_`+c.DefaultQuery("from", "today")+`_`+c.DefaultQuery("to", "today")+
				`.`+map[bool]string{true: "xml", false: "csv"}[contentType == "application/xml"]+`"`)
			c.Status(http.StatusOK)
			if err := write(c, rq); err != nil {
				_ = c.Error(err)
			}
		}
	}
	r.GET("/businesses/:bid/exports/tally.xml", export("tally", "application/xml", func(c *gin.Context, rq ReportQuery) error {
		return h.svc.TallyXML(c.Request.Context(), uid(c), rq, c.Writer)
	}))
	r.GET("/businesses/:bid/exports/journal.csv", export("journal", "text/csv; charset=utf-8", func(c *gin.Context, rq ReportQuery) error {
		return h.svc.JournalCSV(c.Request.Context(), uid(c), rq, c.Writer)
	}))

	// Payments by UPI QR or card terminal
	r.POST("/stores/:sid/payments", func(c *gin.Context) {
		in, ok := bind[StartPaymentInput](c)
		if ok {
			p, err := h.svc.StartPayment(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, p, err)
		}
	})
	r.GET("/stores/:sid/payments/:pid", func(c *gin.Context) {
		p, err := h.svc.PaymentStatus(c.Request.Context(), uid(c), c.Param("sid"), c.Param("pid"))
		apperr.Reply(c, http.StatusOK, p, err)
	})
	r.POST("/stores/:sid/payments/:pid/confirm", func(c *gin.Context) {
		p, err := h.svc.ConfirmPayment(c.Request.Context(), uid(c), c.Param("sid"), c.Param("pid"))
		apperr.Reply(c, http.StatusOK, p, err)
	})
	r.POST("/stores/:sid/payments/:pid/cancel", func(c *gin.Context) {
		p, err := h.svc.CancelPayment(c.Request.Context(), uid(c), c.Param("sid"), c.Param("pid"))
		apperr.Reply(c, http.StatusOK, p, err)
	})
}
