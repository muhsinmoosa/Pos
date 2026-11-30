package hotel

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/auth"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

type handlers struct{ svc *Service }

// bind decodes the body, answering 422 itself when it is malformed.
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

	// /businesses/:bid/hotel — room types and rates.
	b := r.Business
	b.GET("/room-types", func(c *gin.Context) {
		v, err := s.RoomTypes(c.Request.Context(), uid(c), c.Param("bid"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	b.POST("/room-types", func(c *gin.Context) {
		var in RoomTypeInput
		if bind(c, &in) {
			v, err := s.SaveRoomType(c.Request.Context(), uid(c), c.Param("bid"), "", in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	b.PUT("/room-types/:tid", func(c *gin.Context) {
		var in RoomTypeInput
		if bind(c, &in) {
			v, err := s.SaveRoomType(c.Request.Context(), uid(c), c.Param("bid"), c.Param("tid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})

	// /stores/:sid/hotel — one property.
	p := r.Store
	p.GET("/rooms", func(c *gin.Context) {
		v, err := s.Rooms(c.Request.Context(), uid(c), c.Param("sid"), c.Query("all") == "true")
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/rooms", func(c *gin.Context) {
		var in RoomInput
		if bind(c, &in) {
			v, err := s.SaveRoom(c.Request.Context(), uid(c), c.Param("sid"), "", in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.PUT("/rooms/:rid", func(c *gin.Context) {
		var in RoomInput
		if bind(c, &in) {
			v, err := s.SaveRoom(c.Request.Context(), uid(c), c.Param("sid"), c.Param("rid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.PUT("/rooms/:rid/housekeeping", func(c *gin.Context) {
		var in struct {
			Status string `json:"status"`
		}
		if bind(c, &in) {
			v, err := s.SetHousekeeping(c.Request.Context(), uid(c), c.Param("sid"), c.Param("rid"), in.Status)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.GET("/board", func(c *gin.Context) {
		v, err := s.Board(c.Request.Context(), uid(c), c.Param("sid"), c.Query("date"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.GET("/availability", func(c *gin.Context) {
		v, err := s.Availability(c.Request.Context(), uid(c), c.Param("sid"), c.Query("from"), c.Query("to"))
		apperr.Reply(c, http.StatusOK, v, err)
	})

	p.GET("/guests", func(c *gin.Context) {
		v, err := s.Guests(c.Request.Context(), uid(c), c.Param("sid"), c.Query("q"), 50)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/guests", func(c *gin.Context) {
		var in GuestInput
		if bind(c, &in) {
			v, err := s.SaveGuest(c.Request.Context(), uid(c), c.Param("sid"), "", in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.PUT("/guests/:gid", func(c *gin.Context) {
		var in GuestInput
		if bind(c, &in) {
			v, err := s.SaveGuest(c.Request.Context(), uid(c), c.Param("sid"), c.Param("gid"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})

	p.GET("/reservations", func(c *gin.Context) {
		limit, offset := business.Paging(c)
		items, total, err := s.Reservations(c.Request.Context(), uid(c), c.Param("sid"), ListQuery{
			Status: c.Query("status"), Date: c.Query("date"), Arriving: c.Query("arriving"), Leaving: c.Query("leaving"),
			Q: c.Query("q"), Limit: limit, Offset: offset})
		apperr.Reply(c, http.StatusOK, gin.H{"items": items, "total": total}, err)
	})
	p.POST("/reservations", func(c *gin.Context) {
		var in ReservationInput
		if bind(c, &in) {
			v, err := s.CreateReservation(c.Request.Context(), uid(c), c.Param("sid"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})
	p.GET("/reservations/:id", func(c *gin.Context) {
		v, err := s.Reservation(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.PUT("/reservations/:id", func(c *gin.Context) {
		var in UpdateInput
		if bind(c, &in) {
			v, err := s.UpdateReservation(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"), in)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	type roomBody struct {
		RoomID string `json:"roomId"`
	}
	p.POST("/reservations/:id/assign", func(c *gin.Context) {
		var in roomBody
		if bind(c, &in) {
			v, err := s.AssignRoom(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"), in.RoomID)
			apperr.Reply(c, http.StatusOK, v, err)
		}
	})
	p.POST("/reservations/:id/check-in", func(c *gin.Context) {
		var in roomBody
		_ = c.ShouldBindJSON(&in) // body optional
		v, err := s.CheckIn(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"), in.RoomID)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/reservations/:id/check-out", func(c *gin.Context) {
		v, err := s.CheckOut(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/reservations/:id/cancel", func(c *gin.Context) {
		v, err := s.Cancel(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"), false)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/reservations/:id/no-show", func(c *gin.Context) {
		v, err := s.Cancel(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"), true)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.POST("/reservations/:id/folio", func(c *gin.Context) {
		var in EntryInput
		if bind(c, &in) {
			v, err := s.Post(c.Request.Context(), uid(c), c.Param("sid"), c.Param("id"), in)
			apperr.Reply(c, http.StatusCreated, v, err)
		}
	})

	p.POST("/night-audit", func(c *gin.Context) {
		var in struct {
			Date string `json:"date"`
		}
		_ = c.ShouldBindJSON(&in)
		v, err := s.NightAudit(c.Request.Context(), uid(c), c.Param("sid"), in.Date)
		apperr.Reply(c, http.StatusOK, v, err)
	})
	p.GET("/reports/daily", func(c *gin.Context) {
		v, err := s.Daily(c.Request.Context(), uid(c), c.Param("sid"), c.Query("date"))
		apperr.Reply(c, http.StatusOK, v, err)
	})
}
