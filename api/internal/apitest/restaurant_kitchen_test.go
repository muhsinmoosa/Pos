package apitest

import (
	"testing"
)

// Central kitchen: an outlet raises an indent, the kitchen approves it, makes the prep item, dispatches, and the
// outlet receives with a discrepancy. Stock and its cost move from the kitchen to the outlet.
func TestRestaurantCentralKitchen(t *testing.T) {
	e := setup(t)
	f := e.newRestaurant()
	op := newUser("op")
	B, S := "/businesses/"+f.bid+"/restaurant", "/stores/"+f.sid+"/restaurant"
	var er errResp

	e.must(200, op, "PUT", "/platform/businesses/"+f.bid+"/plan", map[string]any{"plan": "pro"}, nil)
	var ckStore storeResp
	e.must(201, f.owner, "POST", "/businesses/"+f.bid+"/stores", map[string]any{"name": "Central kitchen", "code": "CK",
		"timezone": "Asia/Kolkata"}, &ckStore)
	CK := "/stores/" + ckStore.ID + "/restaurant"
	var gravy struct{ ID string }
	e.must(201, f.owner, "POST", B+"/ingredients", map[string]any{"name": "Chicken gravy", "unit": "l", "prep": true, "yield": 2,
		"prepRecipe": []map[string]any{{"ingredientId": f.chicken, "quantity": 1}, {"ingredientId": f.rice, "quantity": 0.5}}}, &gravy)
	for id, n := range map[string]float64{f.rice: 5, f.chicken: 3} {
		e.must(200, f.owner, "POST", CK+"/stock/adjustments", map[string]any{"ingredientId": id, "change": n, "reason": "purchase"}, nil)
	}

	indent := map[string]any{"kitchenId": ckStore.ID, "neededBy": "2026-12-05", "note": "Weekend",
		"lines": []map[string]any{{"ingredientId": gravy.ID, "quantity": 2}, {"ingredientId": f.rice, "quantity": 2}}}
	if got := e.do(f.owner, "POST", S+"/indents", indent, &er); got != 422 || er.Field != "kitchenId" {
		t.Fatalf("not a central kitchen yet: %d %+v", got, er)
	}
	e.must(200, f.owner, "PUT", CK+"/settings", map[string]any{"centralKitchen": true, "discountApprovalBps": 1000}, nil)
	var kitchens []struct{ ID, Code string }
	e.must(200, f.owner, "GET", S+"/kitchens", nil, &kitchens)
	if len(kitchens) != 1 || kitchens[0].Code != "CK" {
		t.Fatalf("kitchens = %+v", kitchens)
	}
	if got := e.do(f.waiter, "POST", S+"/indents", indent, nil); got != 403 {
		t.Fatalf("waiter raises an indent: %d", got)
	}
	type indentResp struct {
		ID, IndentNo, Status string
		TransferID           *string
		Lines                []struct {
			IngredientID string
			Prep         bool
			Requested    float64
			Approved     *float64
			KitchenStock float64
		}
	}
	var in indentResp
	e.must(201, f.owner, "POST", S+"/indents", indent, &in)
	if in.IndentNo != "MAIN/IND/00001" || in.Status != "requested" || len(in.Lines) != 2 || !in.Lines[0].Prep || in.Lines[1].KitchenStock != 5 {
		t.Fatalf("indent = %+v", in)
	}

	// The kitchen sees it, sends 1.5 kg of rice instead of 2, and makes the gravy.
	var incoming []indentResp
	e.must(200, f.owner, "GET", CK+"/indents?direction=incoming", nil, &incoming)
	if len(incoming) != 1 || incoming[0].ID != in.ID {
		t.Fatalf("incoming = %+v", incoming)
	}
	if got := e.do(f.owner, "POST", S+"/indents/"+in.ID+"/review", map[string]any{"approve": true}, nil); got != 404 {
		t.Fatalf("outlet approves its own indent: %d", got)
	}
	if got := e.do(f.owner, "POST", CK+"/kitchen-transfers", map[string]any{"indentId": in.ID}, &er); got != 409 || er.Field != "indentId" {
		t.Fatalf("dispatch before approval: %d %+v", got, er)
	}
	e.must(200, f.owner, "POST", CK+"/indents/"+in.ID+"/review", map[string]any{"approve": true,
		"lines": []map[string]any{{"ingredientId": f.rice, "quantity": 1.5}}}, &in)
	if in.Status != "approved" || *in.Lines[0].Approved != 2 || *in.Lines[1].Approved != 1.5 {
		t.Fatalf("approved = %+v", in)
	}
	// 2 l of gravy: 1 kg chicken (₹240) + 0.5 kg rice (₹40) → ₹140.00 a litre.
	e.must(201, f.owner, "POST", CK+"/production", map[string]any{"ingredientId": gravy.ID, "quantity": 2}, nil)

	type transferResp struct {
		ID, TransferNo, IndentNo, Status string
		Value, ReceivedValue             int64
		Discrepancy                      bool
		Lines                            []struct {
			IngredientID string
			Sent         float64
			Received     *float64
			UnitCost     int64
			Note         string
		}
	}
	var tr transferResp
	e.must(201, f.owner, "POST", CK+"/kitchen-transfers", map[string]any{"indentId": in.ID, "note": "Van 2"}, &tr)
	if tr.TransferNo != "CK/TR/00001" || tr.IndentNo != "MAIN/IND/00001" || tr.Status != "dispatched" || tr.Value != 28000+12000 ||
		len(tr.Lines) != 2 || tr.Lines[0].UnitCost != 14000 {
		t.Fatalf("transfer = %+v", tr)
	}
	if got := e.do(f.owner, "POST", CK+"/kitchen-transfers", map[string]any{"indentId": in.ID}, &er); got != 409 {
		t.Fatalf("dispatched twice: %d %+v", got, er)
	}
	stockOf := func(path, id string) float64 {
		var lines []struct {
			Ingredient struct{ ID string }
			Quantity   float64
		}
		e.must(200, f.owner, "GET", path+"/stock", nil, &lines)
		for _, l := range lines {
			if l.Ingredient.ID == id {
				return l.Quantity
			}
		}
		return 0
	}
	if r, g := stockOf(CK, f.rice), stockOf(CK, gravy.ID); r != 3 || g != 0 {
		t.Fatalf("kitchen stock: rice %v gravy %v", r, g)
	}

	// The outlet receives: 0.2 l of gravy was spilt.
	if got := e.do(f.waiter, "GET", S+"/kitchen-transfers", nil, nil); got != 403 {
		t.Fatalf("waiter sees transfers: %d", got)
	}
	recv := map[string]any{"lines": []map[string]any{{"ingredientId": gravy.ID, "quantity": 1.8, "note": "spilt"}}}
	e.must(200, f.owner, "POST", S+"/kitchen-transfers/"+tr.ID+"/receive", recv, &tr)
	if tr.Status != "received" || !tr.Discrepancy || tr.ReceivedValue != 25200+12000 || *tr.Lines[0].Received != 1.8 || tr.Lines[0].Note != "spilt" {
		t.Fatalf("received = %+v", tr)
	}
	if got := e.do(f.owner, "POST", S+"/kitchen-transfers/"+tr.ID+"/receive", recv, nil); got != 409 {
		t.Fatalf("received twice: %d", got)
	}
	if r, g := stockOf(S, f.rice), stockOf(S, gravy.ID); r != 1+1.5 || g != 1.8 {
		t.Fatalf("outlet stock: rice %v gravy %v", r, g)
	}
	e.must(200, f.owner, "GET", S+"/indents/"+in.ID, nil, &in)
	if in.Status != "received" || in.TransferID == nil || *in.TransferID != tr.ID {
		t.Fatalf("indent after = %+v", in)
	}
	var audit []struct {
		Action string
		Amount int64
	}
	e.must(200, f.owner, "GET", "/businesses/"+f.bid+"/audit?action=restaurant.transfer", nil, &audit)
	if len(audit) != 1 || audit[0].Amount != 2800 {
		t.Fatalf("audit = %+v", audit)
	}

	// Without an indent; a rejected indent can't be dispatched.
	e.must(201, f.owner, "POST", CK+"/kitchen-transfers", map[string]any{"toStoreId": f.sid,
		"lines": []map[string]any{{"ingredientId": f.chicken, "quantity": 0.5}}}, &tr)
	if tr.TransferNo != "CK/TR/00002" || tr.IndentNo != "" {
		t.Fatalf("ad hoc = %+v", tr)
	}
	e.must(201, f.owner, "POST", S+"/indents", indent, &in)
	if got := e.do(f.owner, "POST", CK+"/indents/"+in.ID+"/review", map[string]any{"approve": false}, &er); got != 422 || er.Field != "reply" {
		t.Fatalf("reject without a reason: %d %+v", got, er)
	}
	e.must(200, f.owner, "POST", CK+"/indents/"+in.ID+"/review", map[string]any{"approve": false, "reply": "Closed Sunday"}, &in)
	if in.Status != "rejected" || in.IndentNo != "MAIN/IND/00002" {
		t.Fatalf("rejected = %+v", in)
	}
}
