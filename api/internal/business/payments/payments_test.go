package payments

import (
	"context"
	"testing"
)

func TestUPILink(t *testing.T) {
	got := UPILink("kochimart@okaxis", "Kochi Mart", 11850, "INR", "Bill MAIN-12", "pi_1")
	want := "upi://pay?pa=kochimart%40okaxis&pn=Kochi%20Mart&am=118.50&cu=INR&tn=Bill%20MAIN-12&tr=pi_1"
	if got != want {
		t.Fatalf("%s", got)
	}
	if !ValidVPA("kochimart@okaxis") || ValidVPA("kochimart") || ValidVPA("a@b c") {
		t.Fatal("vpa")
	}
}

func TestSandbox(t *testing.T) {
	var s Sandbox
	ctx := context.Background()
	for amount, want := range map[int64]string{10000: Succeeded, 10013: Failed, 10042: Pending} {
		ref, err := s.Start(ctx, Account{}, Charge{ID: "x", Amount: amount})
		if err != nil {
			t.Fatal(err)
		}
		if st, _, _ := s.Status(ctx, Account{}, Charge{}, ref); st != want {
			t.Errorf("%d: %s", amount, st)
		}
	}
}
