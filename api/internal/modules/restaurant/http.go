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

	// Chain controls (head office).
	b.GET("/chain", func(c *gin.Context) {
		v, err := s.ChainPolicy(c.Request.Context(), uid(c), c.Param("bid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	b.PUT("/chain", func(c *gin.Context) {
		var in ChainPolicy
		if bind(c, &in) {
			v, err := s.SaveChainPolicy(c.Request.Context(), uid(c), c.Param("bid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	b.GET("/price-zones", func(c *gin.Context) {
		v, err := s.PriceZones(c.Request.Context(), uid(c), c.Param("bid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	b.POST("/price-zones", func(c *gin.Context) {
		var in PriceZone
		if bind(c, &in) {
			v, err := s.SavePriceZone(c.Request.Context(), uid(c), c.Param("bid"), "", in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	b.PUT("/price-zones/:zid", func(c *gin.Context) {
		var in PriceZone
		if bind(c, &in) {
			v, err := s.SavePriceZone(c.Request.Context(), uid(c), c.Param("bid"), c.Param("zid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	b.DELETE("/price-zones/:zid", func(c *gin.Context) {
		apperr.Reply(c, http.StatusNoContent, nil, s.DeletePriceZone(c.Request.Context(), uid(c), c.Param("bid"), c.Param("zid")))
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
		var in VoidInput
		_ = c.ShouldBindJSON(&in)
		v, err := s.VoidLine(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), c.Param("lid"), in)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/orders/:oid/kot", func(c *gin.Context) {
		var in KOTInput
		_ = c.ShouldBindJSON(&in)
		v, err := s.SendKOT(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in)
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
		var in BillInput
		_ = c.ShouldBindJSON(&in)
		v, err := s.Bill(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/orders/:oid/reopen", func(c *gin.Context) {
		var in ApprovalInput
		_ = c.ShouldBindJSON(&in)
		v, err := s.Reopen(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in)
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
		var in ApprovalInput
		_ = c.ShouldBindJSON(&in)
		v, err := s.Cancel(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/orders/:oid/customer", func(c *gin.Context) {
		var in struct {
			CustomerID string `json:"customerId"`
		}
		if bind(c, &in) {
			v, err := s.SetCustomer(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in.CustomerID)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/orders/:oid/service-charge", func(c *gin.Context) {
		var in struct {
			Bps int `json:"bps"`
		}
		if bind(c, &in) {
			v, err := s.SetServiceCharge(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in.Bps)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/orders/:oid/split", func(c *gin.Context) {
		var in SplitInput
		if bind(c, &in) {
			v, err := s.Split(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/orders/:oid/merge", func(c *gin.Context) {
		var in struct {
			OrderID string `json:"orderId"`
		}
		if bind(c, &in) {
			v, err := s.Merge(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in.OrderID)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/orders/:oid/guest-lines", func(c *gin.Context) {
		var in GuestLinesInput
		if bind(c, &in) {
			v, err := s.ReviewGuestLines(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.GET("/orders/:oid/invoice", func(c *gin.Context) {
		v, err := s.Invoice(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"))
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
	p.GET("/reports/wastage", func(c *gin.Context) {
		v, err := s.WastageReport(c.Request.Context(), uid(c), c.Param("sid"), c.Query("from"), c.Query("to"))
		apperr.Reply(c, http.StatusOK, v, err)
	})

	p.GET("/settings", func(c *gin.Context) {
		v, err := s.OutletSettings(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.PUT("/settings", func(c *gin.Context) {
		var in Settings
		if bind(c, &in) {
			v, err := s.SaveSettings(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/tables/:tid/qr", func(c *gin.Context) {
		v, err := s.NewTableQR(c.Request.Context(), uid(c), c.Param("sid"), c.Param("tid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})

	// Reservations and the waitlist.
	p.GET("/reservations", func(c *gin.Context) {
		v, err := s.Reservations(c.Request.Context(), uid(c), c.Param("sid"), c.Query("date"), c.Query("active") == "true")
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/reservations", func(c *gin.Context) {
		var in ReservationInput
		if bind(c, &in) {
			v, err := s.CreateReservation(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.PUT("/reservations/:rid", func(c *gin.Context) {
		var in ReservationInput
		if bind(c, &in) {
			v, err := s.UpdateReservation(c.Request.Context(), uid(c), c.Param("sid"), c.Param("rid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/reservations/:rid/seat", func(c *gin.Context) {
		var in SeatInput
		_ = c.ShouldBindJSON(&in)
		v, err := s.Seat(c.Request.Context(), uid(c), c.Param("sid"), c.Param("rid"), in)
		apperr.Reply(c, http.StatusOK, v, err)
	})

	// Refunds of paid bills (credit notes).
	p.POST("/orders/:oid/refunds", func(c *gin.Context) {
		var in RefundInput
		if bind(c, &in) {
			v, err := s.Refund(c.Request.Context(), uid(c), c.Param("sid"), c.Param("oid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.GET("/refunds", func(c *gin.Context) {
		v, err := s.Refunds(c.Request.Context(), uid(c), c.Param("sid"), c.Query("date"), c.Query("orderId"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.GET("/refunds/:rid", func(c *gin.Context) {
		v, err := s.CreditNote(c.Request.Context(), uid(c), c.Param("sid"), c.Param("rid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})

	// Central kitchen: indents from outlets, dispatches and receipts.
	p.GET("/kitchens", func(c *gin.Context) {
		v, err := s.Kitchens(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.GET("/indents", func(c *gin.Context) {
		v, err := s.Indents(c.Request.Context(), uid(c), c.Param("sid"), c.Query("direction"), c.Query("status"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/indents", func(c *gin.Context) {
		var in IndentInput
		if bind(c, &in) {
			v, err := s.CreateIndent(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.GET("/indents/:iid", func(c *gin.Context) {
		v, err := s.Indent(c.Request.Context(), uid(c), c.Param("sid"), c.Param("iid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/indents/:iid/review", func(c *gin.Context) {
		var in IndentReview
		if bind(c, &in) {
			v, err := s.ReviewIndent(c.Request.Context(), uid(c), c.Param("sid"), c.Param("iid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/indents/:iid/cancel", func(c *gin.Context) {
		v, err := s.CancelIndent(c.Request.Context(), uid(c), c.Param("sid"), c.Param("iid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.GET("/kitchen-transfers", func(c *gin.Context) {
		v, err := s.Transfers(c.Request.Context(), uid(c), c.Param("sid"), c.Query("direction"), c.Query("status"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/kitchen-transfers", func(c *gin.Context) {
		var in DispatchInput
		if bind(c, &in) {
			v, err := s.Dispatch(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.GET("/kitchen-transfers/:tid", func(c *gin.Context) {
		v, err := s.Transfer(c.Request.Context(), uid(c), c.Param("sid"), c.Param("tid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/kitchen-transfers/:tid/receive", func(c *gin.Context) {
		var in ReceiveInput
		_ = c.ShouldBindJSON(&in)
		v, err := s.ReceiveTransfer(c.Request.Context(), uid(c), c.Param("sid"), c.Param("tid"), in)
		apperr.Reply(c, http.StatusOK, v, err)
	})

	// Buying ingredients (core can_purchase).
	p.GET("/purchase-orders", func(c *gin.Context) {
		v, err := s.PurchaseOrders(c.Request.Context(), uid(c), c.Param("sid"), c.Query("status"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/purchase-orders", func(c *gin.Context) {
		var in PurchaseOrderInput
		if bind(c, &in) {
			v, err := s.CreatePurchaseOrder(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.GET("/purchase-orders/:pid", func(c *gin.Context) {
		v, err := s.PurchaseOrder(c.Request.Context(), uid(c), c.Param("sid"), c.Param("pid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/purchase-orders/:pid/cancel", func(c *gin.Context) {
		v, err := s.CancelPurchaseOrder(c.Request.Context(), uid(c), c.Param("sid"), c.Param("pid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.GET("/goods-receipts", func(c *gin.Context) {
		v, err := s.GoodsReceipts(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/goods-receipts", func(c *gin.Context) {
		var in GoodsReceiptInput
		if bind(c, &in) {
			v, err := s.ReceiveGoods(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.GET("/goods-receipts/:gid", func(c *gin.Context) {
		v, err := s.GoodsReceipt(c.Request.Context(), uid(c), c.Param("sid"), c.Param("gid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})

	// Prep production, wastage and stock counts.
	p.GET("/production", func(c *gin.Context) {
		v, err := s.Productions(c.Request.Context(), uid(c), c.Param("sid"), c.Query("date"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/production", func(c *gin.Context) {
		var in ProductionInput
		if bind(c, &in) {
			v, err := s.Produce(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.POST("/wastage", func(c *gin.Context) {
		var in WastageInput
		if bind(c, &in) {
			v, err := s.Waste(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.GET("/stock-counts", func(c *gin.Context) {
		v, err := s.StockCounts(c.Request.Context(), uid(c), c.Param("sid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/stock-counts", func(c *gin.Context) {
		var in StockCountInput
		if bind(c, &in) {
			v, err := s.CountStock(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.GET("/stock-counts/:cid", func(c *gin.Context) {
		v, err := s.StockCount(c.Request.Context(), uid(c), c.Param("sid"), c.Param("cid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
}

// registerPublic: QR table ordering, authenticated by the table's secret token (/public/restaurant/qr/:token).
func (h *handlers) registerPublic(r gin.IRoutes) {
	s := h.svc
	r.GET("/qr/:token", func(c *gin.Context) {
		if _, err := s.qrLookup(c.Request.Context(), c.Param("token")); err != nil {
			c.Data(http.StatusNotFound, "text/html; charset=utf-8", []byte("<!doctype html><title>Not found</title><p>This table code isn't taking orders."))
			return
		}
		c.Header("Cache-Control", "no-store")
		c.Header("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'")
		c.Data(http.StatusOK, "text/html; charset=utf-8", []byte(guestPage))
	})
	r.GET("/qr/:token/menu", func(c *gin.Context) {
		v, err := s.GuestMenu(c.Request.Context(), c.Param("token"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	r.GET("/qr/:token/order", func(c *gin.Context) {
		v, err := s.GuestOrder(c.Request.Context(), c.Param("token"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	r.POST("/qr/:token/order", func(c *gin.Context) {
		var in GuestOrderInput
		if bind(c, &in) {
			v, err := s.PlaceGuestOrder(c.Request.Context(), c.Param("token"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
}
