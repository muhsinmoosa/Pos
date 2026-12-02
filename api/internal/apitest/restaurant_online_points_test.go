package apitest

import (
	"testing"
)

// An online order whose platform sends a phone number that matches a customer earns loyalty points on completion;
// one without a match (or a masked number) earns none.
func TestRestaurantOnlinePoints(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	S := "/stores/" + f.sid + "/restaurant"
	BZ := "/businesses/" + f.bid
	e.must(200, f.owner, "PUT", BZ+"/settings/loyalty", map[string]any{"enabled": true, "spendPerPoint": 10000, "pointValue": 100,
		"minRedeem": 1, "expiryDays": 365}, nil)
	var cu customerResp
	e.must(201, f.owner, "POST", BZ+"/customers", map[string]any{"name": "Asha", "phone": "98470 22222"}, &cu)
	var conn struct{ ID, WebhookToken string }
	e.must(200, f.owner, "PUT", S+"/online/connections/sandbox", map[string]any{"platforms": []string{"swiggy"}}, &conn)
	webhook := "/public/restaurant/online/" + conn.ID + "/webhook/" + conn.WebhookToken

	complete := func(ext, phone string) (int64, string) {
		order := map[string]any{"Order": map[string]any{"ExternalID": ext, "Platform": "swiggy", "CustomerName": "Asha",
			"PlatformOrderID": "SW-" + ext, "CustomerPhone": phone, "Lines": []map[string]any{{"ItemRef": f.colaItem, "Name": "Cola", "Quantity": 5, "UnitPrice": 8000,
				"Total": 40000}}, "Subtotal": 40000, "Total": 40000}}
		e.must(200, user{}, "POST", webhook, order, nil)
		e.must(200, user{}, "POST", webhook, map[string]any{"Status": map[string]any{"ExternalID": ext, "Status": "completed"}}, nil)
		var page struct {
			Items []struct {
				ID, Status   string
				PointsEarned int64
			}
		}
		e.must(200, f.waiter, "GET", S+"/orders?type=online&q=SW-"+ext, nil, &page)
		if len(page.Items) != 1 {
			t.Fatalf("order %s = %+v", ext, page)
		}
		return page.Items[0].PointsEarned, page.Items[0].Status
	}
	if n, st := complete("UP-1", "+91-9847022222"); n != 4 || st != "paid" {
		t.Fatalf("matched phone: %d points, %s", n, st)
	}
	if n, _ := complete("UP-2", "+91 98XXXXXX22"); n != 0 {
		t.Fatalf("masked phone: %d points", n)
	}
	if n, _ := complete("UP-3", "+910000000000"); n != 0 {
		t.Fatalf("unknown phone: %d points", n)
	}
	var c struct{ Points int64 }
	e.must(200, f.owner, "GET", BZ+"/customers/"+cu.ID, nil, &c)
	if c.Points != 4 {
		t.Fatalf("customer points = %d", c.Points)
	}
}
