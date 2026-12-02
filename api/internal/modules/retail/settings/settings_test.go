package settings

import "testing"

func TestDecode(t *testing.T) {
	sc := Scale{Prefixes: []string{"21", "22"}, ItemDigits: 5, Embeds: "weight", Decimals: 3}
	// 21 00042 01250 + check digit
	code := withCheck("210004201250")
	l, ok := sc.Decode(code)
	if !ok || l.PLU != "42" || l.Milli != 1250 || l.IsPrice {
		t.Fatalf("weight label = %+v %v", l, ok)
	}
	if _, ok := sc.Decode(code[:12] + "0"); ok && code[12] != '0' {
		t.Fatal("bad check digit accepted")
	}
	if _, ok := sc.Decode(withCheck("230004201250")); ok {
		t.Fatal("other prefix accepted")
	}
	sc.Decimals = 2 // 01250 = 12.50 kg
	if l, _ := sc.Decode(code); l.Milli != 12500 {
		t.Fatalf("2 decimals = %+v", l)
	}
	sc.Embeds = "price"
	if l, ok := sc.Decode(code); !ok || !l.IsPrice || l.Price != 1250 {
		t.Fatalf("price label = %+v", l)
	}
	if !CheckDigitOK("4006381333931") {
		t.Fatal("known EAN-13 rejected")
	}
}

func withCheck(twelve string) string {
	sum := 0
	for i := range 12 {
		d := int(twelve[i] - '0')
		if i%2 == 1 {
			d *= 3
		}
		sum += d
	}
	return twelve + string(rune('0'+(10-sum%10)%10))
}
