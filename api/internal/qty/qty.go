// Package qty converts API quantities (decimal numbers, up to 3 places) to and from thousandths ("milli"),
// which is how they are stored and summed, so 0.1 + 0.2 kg is exactly 0.3 kg.
package qty

import "math"

const max = 1_000_000_000 // a billion units is plenty for one line or stock count

// ToMilli converts a quantity. ok is false for NaN, more than 3 decimal places, or out of range.
func ToMilli(q float64) (int64, bool) {
	if math.IsNaN(q) || math.IsInf(q, 0) || math.Abs(q) > max {
		return 0, false
	}
	m := math.Round(q * 1000)
	if math.Abs(q*1000-m) > 1e-6 {
		return 0, false
	}
	return int64(m), true
}

func FromMilli(m int64) float64 { return float64(m) / 1000 }

// Amount returns round(unitPrice × milli / 1000), half away from zero, in integer maths.
func Amount(unitPrice, milli int64) int64 {
	return DivRound(unitPrice*milli, 1000)
}

// DivRound divides with rounding half away from zero.
func DivRound(a, b int64) int64 {
	if b < 0 {
		a, b = -a, -b
	}
	if a >= 0 {
		return (a + b/2) / b
	}
	return -((-a + b/2) / b)
}
