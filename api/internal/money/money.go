// Package money has the integer money maths every module shares. Amounts are int64 minor units (paise, cents);
// tax rates are basis points (1800 = 18%). Rounding is half away from zero.
package money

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

// Tax works out the tax and the total of an amount. With tax-inclusive prices the tax is taken out of the amount
// (total = amount); otherwise it is added on top.
func Tax(amount int64, rateBps int, pricesIncludeTax bool) (tax, total int64) {
	if pricesIncludeTax {
		return DivRound(amount*int64(rateBps), 10000+int64(rateBps)), amount
	}
	tax = DivRound(amount*int64(rateBps), 10000)
	return tax, amount + tax
}
