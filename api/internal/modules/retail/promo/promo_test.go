package promo

import (
	"testing"
	"time"
)

func TestApply(t *testing.T) {
	at := time.Date(2026, 12, 3, 18, 30, 0, 0, time.UTC) // a Thursday
	lines := []Line{
		{ProductID: "soap", CategoryID: "bath", Milli: 3000, UnitPrice: 4000, Gross: 12000},
		{ProductID: "shampoo", CategoryID: "bath", Milli: 1000, UnitPrice: 20000, Gross: 20000},
		{ProductID: "rice", Milli: 2500, UnitPrice: 10000, Gross: 25000},
	}
	b2g1 := Promotion{ID: "b", Name: "Soap 2+1", Kind: "buy_x_get_y", ProductIDs: []string{"soap"}, Params: Params{BuyQty: 2, GetQty: 1}}
	got := Apply(lines, []Promotion{b2g1}, at, nil)
	if got[0] == nil || got[0].Amount != 4000 || got[1] != nil {
		t.Fatalf("buy 2 get 1: %+v", got)
	}
	// A 10% bath discount (1200 + 2000) gives less than the soap offer (4000), so it loses and the shampoo gets nothing.
	cat := Promotion{ID: "c", Name: "Bath 10%", Kind: "discount", CategoryIDs: []string{"bath"}, Params: Params{PercentBps: 1000}}
	got = Apply(lines, []Promotion{b2g1, cat}, at, nil)
	if got[0].ID != "b" || got[1] != nil {
		t.Fatalf("competing: %+v %+v", got[0], got[1])
	}
	// Slabs: 2.5 kg of rice reaches the 2 kg slab.
	slab := Promotion{ID: "s", Name: "Rice slab", Kind: "slab", ProductIDs: []string{"rice"},
		Params: Params{Slabs: []Slab{{MinQty: 2, PercentBps: 500}, {MinQty: 5, PercentBps: 1000}}}}
	if got = Apply(lines, []Promotion{slab}, at, nil); got[2] == nil || got[2].Amount != 1250 {
		t.Fatalf("slab: %+v", got[2])
	}
	// Bundle: soap + shampoo for 22000 (normal 24000).
	bundle := Promotion{ID: "u", Name: "Bath combo", Kind: "bundle", Params: Params{Items: []BundleItem{{"soap", 1}, {"shampoo", 1}}, Price: 22000}}
	got = Apply(lines, []Promotion{bundle}, at, nil)
	if got[0] == nil || got[1] == nil || got[0].Amount+got[1].Amount != 2000 {
		t.Fatalf("bundle: %+v %+v", got[0], got[1])
	}
	// Schedules and coupons.
	evening := slab
	evening.StartTime, evening.EndTime = "17:00", "19:00"
	evening.Days = []int{4}
	if got = Apply(lines, []Promotion{evening}, at, nil); got[2] == nil {
		t.Fatal("happy hour should run")
	}
	evening.Days = []int{5}
	if got = Apply(lines, []Promotion{evening}, at, nil); got[2] != nil {
		t.Fatal("Friday only should not run on Thursday")
	}
	coupon := cat
	coupon.CouponCode = "BATH10"
	if got = Apply(lines, []Promotion{coupon}, at, nil); got[0] != nil {
		t.Fatal("coupon promotion without the code")
	}
	if got = Apply(lines, []Promotion{coupon}, at, []string{"bath10"}); got[0] == nil {
		t.Fatal("coupon promotion with the code")
	}
	end := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	old := cat
	old.EndsOn = &end
	if got = Apply(lines, []Promotion{old}, at, nil); got[0] != nil {
		t.Fatal("ended promotion ran")
	}
}
