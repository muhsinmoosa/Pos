// Package hotel is the hotel ERP module: room types and rates (business-wide), rooms and housekeeping per property,
// guests, reservations with availability (a room can never be double-booked: the database refuses overlapping
// stays), check-in/out, the guest folio (room nights, extra charges, payments), night audit and the daily report.
//
// A "store" in the core is a property here. Routes: /businesses/:bid/hotel/room-types and
// /stores/:sid/hotel/{rooms,board,availability,guests,reservations,night-audit,reports}.
// Tables: hotel_* (migrations/). Permissions: hotel.fga. Roles: receptionist, housekeeper. Limit: hotel.rooms.
package hotel

import (
	"context"
	"embed"
	"io/fs"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/module"
	"github.com/muhsinmoosa/pos/api/internal/plans"
)

//go:embed migrations/*.sql
var migrations embed.FS

//go:embed hotel.fga
var fga string

const ID = "hotel"

// LimitRooms is the plan limit on active rooms across the business.
const LimitRooms = "hotel.rooms"

// OpenFGA relations (hotel.fga).
const (
	CanManageHotel      authz.Relation = "can_manage_hotel" // business
	CanManageRooms      authz.Relation = "can_manage_rooms"
	CanFrontDesk        authz.Relation = "can_front_desk"
	CanHousekeep        authz.Relation = "can_housekeep"
	CanViewHotelReports authz.Relation = "can_view_hotel_reports"
)

var Info = module.Info{
	ID:          ID,
	Name:        "Hotel",
	Description: "Hotels and guest houses: rooms and rates, reservations, check-in/out, guest bills, housekeeping, night audit",
	Roles: []module.Role{
		{ID: "receptionist", Name: "Receptionist", Description: "Front desk: reservations, check-in/out, guest bills"},
		{ID: "housekeeper", Name: "Housekeeper", Description: "Sees the room board and updates cleaning status"},
	},
	Limits: []module.Limit{
		// Placeholder for the free plan; change here.
		{Key: LimitRooms, Name: "Rooms", Max: map[plans.ID]*int{plans.Free: plans.Ptr(10)}},
	},
}

type Module struct{ svc *Service }

func Definition() *Module { return &Module{} }

func (m *Module) Wire(pool *pgxpool.Pool, biz *business.Service) {
	m.svc = &Service{pool: pool, biz: biz, now: time.Now}
}

func (m *Module) Info() module.Info { return Info }

func (m *Module) Migrations() fs.FS {
	sub, _ := fs.Sub(migrations, "migrations")
	return sub
}

func (m *Module) FGA() string { return fga }

func (m *Module) Routes(r module.Routes) { (&handlers{svc: m.svc}).register(r) }

func (m *Module) Usage(ctx context.Context, q module.Querier, businessID string) (map[string]int, error) {
	var n int
	err := q.QueryRow(ctx, `SELECT count(*) FROM hotel_rooms WHERE business_id = $1 AND active`, businessID).Scan(&n)
	return map[string]int{LimitRooms: n}, err
}

type Service struct {
	pool *pgxpool.Pool
	biz  *business.Service
	now  func() time.Time
}

const dateLayout = "2006-01-02"

// parseDate reads a YYYY-MM-DD night.
func parseDate(field, s string) (time.Time, error) {
	d, err := time.Parse(dateLayout, s)
	if err != nil {
		return time.Time{}, apperr.Invalidf(field, "YYYY-MM-DD")
	}
	return d, nil
}

// today is the property's current date (in its time zone), as a UTC midnight like the dates Postgres returns.
func (s *Service) today(ctx context.Context, storeID string) (time.Time, error) {
	var tzName string
	if err := s.pool.QueryRow(ctx, `SELECT timezone FROM stores WHERE id = $1`, storeID).Scan(&tzName); err != nil {
		return time.Time{}, err
	}
	tz, err := time.LoadLocation(tzName)
	if err != nil {
		tz = time.UTC
	}
	n := s.now().In(tz)
	return time.Date(n.Year(), n.Month(), n.Day(), 0, 0, 0, 0, time.UTC), nil
}
