package apitest

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
)

type reservationResp struct {
	ID             string
	ConfirmationNo string
	Status         string
	Arrival        string
	Departure      string
	Nights         int
	Rate           int64
	Balance        int64
	Room           *struct{ ID, Number string }
	Guest          struct{ ID, Name string }
	Folio          *struct {
		Charges, Tax, Payments, Refunds, Balance int64
		UnpostedNights                           int
		UnpostedRoomCharges, DueAtCheckout       int64
		Entries                                  []struct{ Kind string }
	}
}

func kolkataDay(offset int) string {
	tz, _ := time.LoadLocation("Asia/Kolkata")
	return time.Now().In(tz).AddDate(0, 0, offset).Format("2006-01-02")
}

// newHotel: a hotel-only business (tax-exclusive rates) with one property, a room type and rooms 101–103.
func (e *env) newHotel(owner user) (bid, sid, typeID string, rooms []string) {
	e.t.Helper()
	var b bizResp
	e.must(201, owner, "POST", "/businesses", map[string]any{"name": "Sea View Inn", "storeName": "Beach", "timezone": "Asia/Kolkata",
		"pricesIncludeTax": false, "modules": []string{"hotel"}}, &b)
	if len(b.Modules) != 1 || b.Modules[0] != "hotel" {
		e.t.Fatalf("modules = %v", b.Modules)
	}
	var stores []storeResp
	e.must(200, owner, "GET", "/businesses/"+b.ID+"/stores", nil, &stores)
	var rt struct{ ID string }
	e.must(201, owner, "POST", "/businesses/"+b.ID+"/hotel/room-types", map[string]any{"name": "Deluxe King", "code": "dlxk",
		"baseRate": 400000, "maxAdults": 2, "maxChildren": 1, "taxRateBps": 1200}, &rt)
	for _, n := range []string{"101", "102", "103"} {
		var r struct{ ID string }
		e.must(201, owner, "POST", "/stores/"+stores[0].ID+"/hotel/rooms", map[string]any{"roomTypeId": rt.ID, "number": n, "floor": "1"}, &r)
		rooms = append(rooms, r.ID)
	}
	return b.ID, stores[0].ID, rt.ID, rooms
}

func TestHotelStay(t *testing.T) {
	e := setup(t)
	owner, rita, hank := newUser("owner"), newUser("rita"), newUser("hank")
	bid, sid, typeID, rooms := e.newHotel(owner)
	base := "/stores/" + sid + "/hotel"
	today, tomorrow, in3 := kolkataDay(0), kolkataDay(1), kolkataDay(3)

	// Staff: a receptionist and a housekeeper (hotel roles).
	for _, u := range []user{rita, hank} {
		e.must(200, u, "GET", "/me", nil, nil)
	}
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": rita.email, "role": "receptionist"}, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": hank.email, "role": "housekeeper"}, nil)

	// Rita books three Deluxe Kings for tonight and tomorrow; a fourth doesn't fit.
	book := func(guest string, roomID string, arrival, departure string) (int, reservationResp) {
		var r reservationResp
		body := map[string]any{"guest": map[string]any{"name": guest, "phone": "+91 98" + guest[:1]}, "roomTypeId": typeID,
			"arrival": arrival, "departure": departure, "adults": 2, "source": "phone"}
		if roomID != "" {
			body["roomId"] = roomID
		}
		return e.do(rita, "POST", base+"/reservations", body, &r), r
	}
	st, asha := book("Asha", rooms[0], today, in3)
	if st != 201 || asha.Nights != 3 || asha.Rate != 400000 || asha.Room == nil || asha.Status != "confirmed" {
		t.Fatalf("book asha: %d %+v", st, asha)
	}
	if st, _ := book("Ben", rooms[0], tomorrow, in3); st != 409 {
		t.Fatalf("double booking room 101: %d", st)
	}
	if st, _ := book("Ben", "", tomorrow, in3); st != 201 {
		t.Fatalf("book ben: %d", st)
	}
	if st, _ := book("Cara", "", today, in3); st != 201 {
		t.Fatalf("book cara: %d", st)
	}
	if st, _ := book("Dev", "", tomorrow, in3); st != 409 {
		t.Fatalf("overbooking the type: %d", st)
	}
	var avail []struct{ Rooms, Free int }
	e.must(200, rita, "GET", base+"/availability?from="+tomorrow+"&to="+in3, nil, &avail)
	if len(avail) != 1 || avail[0].Rooms != 3 || avail[0].Free != 0 {
		t.Fatalf("availability = %+v", avail)
	}
	if st, _ := book("Eve", "", kolkataDay(-1), today); st != 422 {
		t.Fatalf("booking in the past: %d", st)
	}

	// Check in Asha, add a minibar charge (12% on top), pay part.
	var r reservationResp
	e.must(200, rita, "POST", base+"/reservations/"+asha.ID+"/check-in", nil, &r)
	if r.Status != "checked_in" || r.Folio.UnpostedNights != 3 || r.Folio.DueAtCheckout != 3*448000 {
		t.Fatalf("checked in: %+v %+v", r, r.Folio)
	}
	e.must(201, rita, "POST", base+"/reservations/"+asha.ID+"/folio", map[string]any{"kind": "charge", "description": "Minibar",
		"amount": 50000, "taxRateBps": 1200}, &r)
	e.must(201, rita, "POST", base+"/reservations/"+asha.ID+"/folio", map[string]any{"kind": "payment", "method": "card", "amount": 300000}, &r)
	if r.Folio.Charges != 56000 || r.Folio.Payments != 300000 || r.Balance != -244000 {
		t.Fatalf("folio: %+v balance %d", r.Folio, r.Balance)
	}
	// Night audit posts tonight once.
	var audit struct{ Posted int }
	e.must(200, rita, "POST", base+"/night-audit", nil, &audit)
	e.must(200, rita, "POST", base+"/night-audit", nil, &audit)
	if audit.Posted != 0 {
		t.Fatalf("second audit posted %d", audit.Posted)
	}

	// Asha leaves early (today): one night is charged, the bill must be settled first.
	var due422 struct {
		Field  string
		Amount int64
	}
	if got := e.do(rita, "POST", base+"/reservations/"+asha.ID+"/check-out", nil, &due422); got != 422 || due422.Field != "balance" || due422.Amount != 204000 {
		t.Fatalf("check-out with balance: %d %+v", got, due422)
	}
	e.must(200, rita, "GET", base+"/reservations/"+asha.ID, nil, &r)
	due := r.Folio.Balance // 448000 room + 56000 minibar − 300000 paid
	if due != 204000 {
		t.Fatalf("due = %d (%+v)", due, r.Folio)
	}
	e.must(201, rita, "POST", base+"/reservations/"+asha.ID+"/folio", map[string]any{"kind": "payment", "method": "cash", "amount": due}, nil)
	e.must(200, rita, "POST", base+"/reservations/"+asha.ID+"/check-out", nil, &r)
	if r.Status != "checked_out" || r.Departure != tomorrow || r.Nights != 1 || r.Folio.Balance != 0 {
		t.Fatalf("checked out: %+v", r)
	}

	// Housekeeping: room 101 is dirty; Hank cleans it. Hank can't see reservations; Rita can't add rooms.
	var board []struct {
		Room struct {
			Number, Housekeeping string
		}
		Occupant *reservationResp
	}
	e.must(200, hank, "GET", base+"/board", nil, &board)
	if board[0].Room.Number != "101" || board[0].Room.Housekeeping != "dirty" || board[0].Occupant != nil {
		t.Fatalf("board = %+v", board[0])
	}
	e.must(200, hank, "PUT", base+"/rooms/"+rooms[0]+"/housekeeping", map[string]any{"status": "clean"}, nil)
	for _, c := range []struct {
		u            user
		method, path string
		body         any
		want         int
	}{
		{hank, "GET", base + "/reservations", nil, 403},
		{rita, "POST", base + "/rooms", map[string]any{"roomTypeId": typeID, "number": "104"}, 403},
		{rita, "POST", "/businesses/" + bid + "/hotel/room-types", map[string]any{"name": "x", "code": "X", "baseRate": 1}, 403},
		{rita, "GET", base + "/reports/daily", nil, 403},
	} {
		if got := e.do(c.u, c.method, c.path, c.body, nil); got != c.want {
			t.Errorf("%s %s %s: %d, want %d", c.u.email, c.method, c.path, got, c.want)
		}
	}

	var rep struct {
		Rooms, Occupied, OccupancyBps, Arrivals, Departures int
		RoomRevenue, ADR, OtherCharges                      int64
		Payments                                            map[string]int64
	}
	e.must(200, owner, "GET", base+"/reports/daily", nil, &rep)
	if rep.Rooms != 3 || rep.Occupied != 1 || rep.OccupancyBps != 3333 || rep.RoomRevenue != 448000 || rep.ADR != 448000 ||
		rep.OtherCharges != 56000 || rep.Arrivals != 1 || rep.Departures != 1 || rep.Payments["card"] != 300000 || rep.Payments["cash"] != 204000 {
		t.Fatalf("report = %+v", rep)
	}
}

func TestModulesAreSeparate(t *testing.T) {
	e := setup(t)
	owner, rita := newUser("owner"), newUser("rita")
	bid, sid, typeID, _ := e.newHotel(owner)
	e.must(200, rita, "GET", "/me", nil, nil)

	// Retail is off for this business: its routes and roles don't exist here.
	if got := e.do(owner, "GET", "/businesses/"+bid+"/retail/products", nil, nil); got != 404 {
		t.Fatalf("retail route with retail off: %d", got)
	}
	if got := e.do(owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": rita.email, "role": "cashier"}, nil); got != 422 {
		t.Fatalf("cashier role with retail off: %d", got)
	}
	// Turn on retail (a gift shop in the lobby): the receptionist can also be its cashier.
	var b bizResp
	e.must(200, owner, "PUT", "/businesses/"+bid+"/modules/retail", nil, &b)
	if len(b.Modules) != 2 {
		t.Fatalf("modules = %v", b.Modules)
	}
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": rita.email, "role": "receptionist"}, nil)
	var m struct{ Roles []string }
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": rita.email, "role": "cashier"}, &m)
	if len(m.Roles) != 2 {
		t.Fatalf("roles = %v", m.Roles)
	}
	p := struct{ ID string }{}
	e.must(201, owner, "POST", "/businesses/"+bid+"/retail/products", map[string]any{"name": "Sunscreen", "price": 45000}, &p)
	e.must(201, rita, "POST", "/stores/"+sid+"/retail/sales", map[string]any{"id": uuid.NewString(),
		"lines": []map[string]any{{"productId": p.ID, "quantity": 1}}, "payments": []map[string]any{{"method": "upi", "amount": 45000}}}, nil)

	// Taking the cashier role away leaves her a receptionist.
	e.must(204, owner, "DELETE", "/stores/"+sid+"/members/"+rita.id+"?role=cashier", nil, nil)
	if got := e.do(rita, "GET", "/stores/"+sid+"/retail/catalog", nil, nil); got != 403 {
		t.Fatalf("catalog without cashier role: %d", got)
	}
	e.must(200, rita, "GET", "/stores/"+sid+"/hotel/reservations", nil, nil)

	// A business keeps at least one module; turning hotel off hides it (data kept) until it's back on.
	e.must(200, owner, "DELETE", "/businesses/"+bid+"/modules/hotel", nil, nil)
	if got := e.do(owner, "GET", "/stores/"+sid+"/hotel/rooms", nil, nil); got != 404 {
		t.Fatalf("hotel off: %d", got)
	}
	if got := e.do(owner, "DELETE", "/businesses/"+bid+"/modules/retail", nil, nil); got != 422 {
		t.Fatalf("removing the last module: %d", got)
	}
	e.must(200, owner, "PUT", "/businesses/"+bid+"/modules/hotel", nil, nil)
	var rooms []struct{ Number string }
	e.must(200, owner, "GET", "/stores/"+sid+"/hotel/rooms", nil, &rooms)
	if len(rooms) != 3 {
		t.Fatalf("rooms after turning hotel back on: %d", len(rooms))
	}

	// Free plan: 10 rooms.
	for i := 4; i <= 10; i++ {
		e.must(201, owner, "POST", "/stores/"+sid+"/hotel/rooms", map[string]any{"roomTypeId": typeID, "number": fmt.Sprint(100 + i)}, nil)
	}
	var er errResp
	if got := e.do(owner, "POST", "/stores/"+sid+"/hotel/rooms", map[string]any{"roomTypeId": typeID, "number": "111"}, &er); got != 402 ||
		er.Limit != "hotel.rooms" || er.Max != 10 {
		t.Fatalf("11th room: %d %+v", got, er)
	}
	e.must(200, owner, "GET", "/businesses/"+bid, nil, &b)
	if b.Usage["hotel.rooms"] != 10 || *b.Limits["hotel.rooms"] != 10 {
		t.Fatalf("usage = %v limits = %v", b.Usage, b.Limits)
	}
}
