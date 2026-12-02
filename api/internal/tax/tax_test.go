package tax

import "testing"

func sum(r Result) int64 {
	var n int64
	for _, c := range r.Components {
		n += c.Amount
	}
	return n
}

func TestComputeGST(t *testing.T) {
	r := gst(18)
	// ₹118.00 inclusive → ₹100 taxable, ₹9 + ₹9.
	in := Compute(11800, r, true, false)
	if in.Taxable != 10000 || in.Tax != 1800 || in.Total != 11800 || in.Components[0].Amount != 900 || in.Components[1].Amount != 900 {
		t.Fatalf("inclusive intra-state: %+v", in)
	}
	inter := Compute(11800, r, true, true)
	if len(inter.Components) != 1 || inter.Components[0].Name != "IGST" || inter.Components[0].Amount != 1800 {
		t.Fatalf("inter-state: %+v", inter)
	}
	ex := Compute(10000, r, false, false)
	if ex.Total != 11800 || ex.Tax != 1800 {
		t.Fatalf("exclusive: %+v", ex)
	}
	// Odd amounts: the components always add up to the tax.
	for _, a := range []int64{1, 99, 101, 12345, 99999} {
		for _, incl := range []bool{true, false} {
			res := Compute(a, r, incl, false)
			if sum(res) != res.Tax || res.Taxable+res.Tax != res.Total {
				t.Fatalf("%d incl=%v: %+v", a, incl, res)
			}
		}
	}
}

func TestLegacyAndPresets(t *testing.T) {
	if Compute(1000, Legacy(0), true, false).Tax != 0 {
		t.Fatal("no tax")
	}
	if res := Compute(10500, Legacy(500), true, false); res.Tax != 500 {
		t.Fatalf("legacy 5%%: %+v", res)
	}
	if p := PresetFor("in"); p.TaxIDLabel != "GSTIN" || len(p.Rates) != 4 {
		t.Fatalf("IN preset: %+v", p)
	}
	if p := PresetFor("ZZ"); len(p.Rates) == 0 {
		t.Fatal("generic preset")
	}
	if single("VAT", 75).Components[0].RateBps != 750 || single("VAT", 75).Name != "VAT 7.5%" {
		t.Fatal("single")
	}
	if !InterRegion("32", "29") || InterRegion("32", "") || InterRegion("32", "32") {
		t.Fatal("InterRegion")
	}
}
