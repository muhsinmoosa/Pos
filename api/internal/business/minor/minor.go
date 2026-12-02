// Package minor turns integer minor units into decimal text for documents sent outside the API (e-invoices,
// accounting exports, UPI links). It never uses floats.
package minor

import (
	"strconv"
	"strings"
)

// Digits is how many decimals a currency has (ISO 4217): 0 for JPY, 3 for KWD, 2 for most.
func Digits(currency string) int {
	switch strings.ToUpper(currency) {
	case "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF":
		return 0
	case "BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND":
		return 3
	}
	return 2
}

// Format writes n minor units with the currency's decimals: 11800 INR → "118.00", -5 → "-0.05".
func Format(n int64, currency string) string {
	return FormatDigits(n, Digits(currency))
}

func FormatDigits(n int64, digits int) string {
	sign := ""
	if n < 0 {
		sign, n = "-", -n
	}
	if digits == 0 {
		return sign + strconv.FormatInt(n, 10)
	}
	pow := int64(1)
	for range digits {
		pow *= 10
	}
	frac := strconv.FormatInt(n%pow, 10)
	return sign + strconv.FormatInt(n/pow, 10) + "." + strings.Repeat("0", digits-len(frac)) + frac
}
