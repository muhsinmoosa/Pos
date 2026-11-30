package money

import "testing"

func TestTax(t *testing.T) {
	for _, c := range []struct {
		amount     int64
		rate       int
		incl       bool
		tax, total int64
	}{
		{18000, 500, true, 857, 18000},    // 180.00 incl 5% → 8.57
		{7000, 1800, true, 1068, 7000},    // 70.00 incl 18% → 10.68
		{29997, 1200, false, 3600, 33597}, // 299.97 + 12% = 35.9964 → 36.00
		{100000, 0, false, 0, 100000},
	} {
		tax, total := Tax(c.amount, c.rate, c.incl)
		if tax != c.tax || total != c.total {
			t.Errorf("Tax(%d, %d, %v) = %d, %d; want %d, %d", c.amount, c.rate, c.incl, tax, total, c.tax, c.total)
		}
	}
	if DivRound(-15, 10) != -2 || DivRound(14, 10) != 1 || DivRound(15, -10) != -2 {
		t.Error("DivRound")
	}
}
