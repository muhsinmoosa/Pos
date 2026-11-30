package hotel

import (
	"context"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/money"
)

// DailyReport is a property's night: occupancy, room revenue and the usual hotel ratios, plus the day's money.
type DailyReport struct {
	Date          string           `json:"date"`
	Rooms         int              `json:"rooms"`         // in service
	Occupied      int              `json:"occupied"`      // stays covering the night
	OccupancyBps  int              `json:"occupancyBps"`  // occupied / rooms, basis points (8500 = 85%)
	RoomRevenue   int64            `json:"roomRevenue"`   // room nights posted for the night, incl. tax
	ADR           int64            `json:"adr"`           // average daily rate = room revenue / occupied
	RevPAR        int64            `json:"revpar"`        // room revenue / rooms
	OtherCharges  int64            `json:"otherCharges"`  // extras posted that day
	Arrivals      int              `json:"arrivals"`      // checked in that day
	Departures    int              `json:"departures"`    // checked out that day
	NoShows       int              `json:"noShows"`       // marked that day
	Payments      map[string]int64 `json:"payments"`      // taken that day, by method, net of refunds
	PendingAudits int              `json:"pendingAudits"` // in-house stays without that night posted
}

func (s *Service) Daily(ctx context.Context, userID, storeID, date string) (DailyReport, error) {
	if err := s.biz.RequireStore(ctx, userID, CanViewHotelReports, storeID); err != nil {
		return DailyReport{}, err
	}
	day, err := s.today(ctx, storeID)
	if err != nil {
		return DailyReport{}, err
	}
	if date != "" {
		if day, err = parseDate("date", date); err != nil {
			return DailyReport{}, err
		}
	}
	// The day in the property's time zone, for timestamps.
	var tzName string
	if err := s.pool.QueryRow(ctx, `SELECT timezone FROM stores WHERE id = $1`, storeID).Scan(&tzName); err != nil {
		return DailyReport{}, err
	}
	tz, err := time.LoadLocation(tzName)
	if err != nil {
		tz = time.UTC
	}
	from := time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, tz)
	to := from.AddDate(0, 0, 1)

	r := DailyReport{Date: day.Format(dateLayout), Payments: map[string]int64{"cash": 0, "card": 0, "upi": 0, "other": 0}}
	err = s.pool.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM hotel_rooms WHERE store_id = $1 AND active AND NOT out_of_service),
		(SELECT count(*) FROM hotel_reservations WHERE store_id = $1 AND status IN ('checked_in', 'checked_out')
			AND arrival <= $2 AND departure > $2),
		(SELECT COALESCE(sum(f.amount), 0) FROM hotel_folio_entries f JOIN hotel_reservations r ON r.id = f.reservation_id
			WHERE r.store_id = $1 AND f.kind = 'room' AND f.night = $2),
		(SELECT COALESCE(sum(f.amount), 0) FROM hotel_folio_entries f JOIN hotel_reservations r ON r.id = f.reservation_id
			WHERE r.store_id = $1 AND f.kind = 'charge' AND f.created_at >= $3 AND f.created_at < $4),
		(SELECT count(*) FROM hotel_reservations WHERE store_id = $1 AND checked_in_at >= $3 AND checked_in_at < $4),
		(SELECT count(*) FROM hotel_reservations WHERE store_id = $1 AND checked_out_at >= $3 AND checked_out_at < $4),
		(SELECT count(*) FROM hotel_reservations WHERE store_id = $1 AND status = 'no_show' AND cancelled_at >= $3 AND cancelled_at < $4),
		(SELECT count(*) FROM hotel_reservations r WHERE r.store_id = $1 AND r.status = 'checked_in' AND r.rate > 0
			AND r.arrival <= $2 AND r.departure > $2 AND NOT EXISTS (SELECT 1 FROM hotel_folio_entries f
				WHERE f.reservation_id = r.id AND f.kind = 'room' AND f.night = $2))`,
		storeID, day, from, to).Scan(&r.Rooms, &r.Occupied, &r.RoomRevenue, &r.OtherCharges, &r.Arrivals, &r.Departures,
		&r.NoShows, &r.PendingAudits)
	if err != nil {
		return r, err
	}
	if r.Rooms > 0 {
		r.OccupancyBps = int(money.DivRound(int64(r.Occupied)*10000, int64(r.Rooms)))
		r.RevPAR = money.DivRound(r.RoomRevenue, int64(r.Rooms))
	}
	if r.Occupied > 0 {
		r.ADR = money.DivRound(r.RoomRevenue, int64(r.Occupied))
	}
	rows, err := s.pool.Query(ctx, `SELECT f.method, sum(CASE WHEN f.kind = 'refund' THEN -f.amount ELSE f.amount END)
		FROM hotel_folio_entries f JOIN hotel_reservations r ON r.id = f.reservation_id
		WHERE r.store_id = $1 AND f.kind IN ('payment', 'refund') AND f.created_at >= $2 AND f.created_at < $3
		GROUP BY f.method`, storeID, from, to)
	if err != nil {
		return r, err
	}
	defer rows.Close()
	for rows.Next() {
		var m string
		var a int64
		if err := rows.Scan(&m, &a); err != nil {
			return r, err
		}
		r.Payments[m] = a
	}
	return r, rows.Err()
}
