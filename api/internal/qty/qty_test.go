package qty

import "testing"

func TestToMilli(t *testing.T) {
	for _, c := range []struct {
		in   float64
		want int64
		ok   bool
	}{{1, 1000, true}, {0.1, 100, true}, {1.255, 1255, true}, {2.0001, 0, false}, {-0.5, -500, true}} {
		got, ok := ToMilli(c.in)
		if ok != c.ok || (ok && got != c.want) {
			t.Errorf("ToMilli(%v) = %d, %v; want %d, %v", c.in, got, ok, c.want, c.ok)
		}
	}
}

func TestAmount(t *testing.T) {
	if got := Amount(4999, 1500); got != 7499 { // 74.985 → 74.99
		t.Errorf("Amount = %d", got)
	}
	if got := DivRound(-15, 10); got != -2 {
		t.Errorf("DivRound(-15,10) = %d", got)
	}
	if got := DivRound(14, 10); got != 1 {
		t.Errorf("DivRound(14,10) = %d", got)
	}
}
