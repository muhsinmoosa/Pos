package apitest

import (
	"fmt"
	"testing"

	"github.com/google/uuid"
)

// Retail Phase 2 at the till: packs and extra barcodes, MRP, weighing-scale labels, variants, price lists,
// promotions, held bills and exchanges.

// ean13 adds the check digit to 12 digits.
func ean13(twelve string) string {
	sum := 0
	for i, r := range twelve {
		d := int(r - '0')
		if i%2 == 1 {
			d *= 3
		}
		sum += d
	}
	return fmt.Sprintf("%s%d", twelve, (10-sum%10)%10)
}

func TestRetailPacksScaleVariants(t *testing.T) {
	e := setup(t)
	owner, cashier := newUser("owner"), newUser("cashier")
	bid, sid := e.newBusiness(owner, true)
	e.must(200, cashier, "GET", "/me", nil, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	base := "/businesses/" + bid + "/retail/products"

	// Packs: a case of 12 with its own price, under its own barcode.
	var cola struct {
		ID       string
		AboveMRP bool `json:"aboveMrp"`
		Barcodes []struct {
			ID       string
			PackSize float64
			Price    *int64
		}
	}
	e.must(201, owner, "POST", base, map[string]any{"name": "Cola", "price": 4000, "mrp": 3900, "barcode": "8900001",
		"barcodes": []map[string]any{{"barcode": "8900012", "label": "Case of 12", "packSize": 12, "price": 42000}}}, &cola)
	if len(cola.Barcodes) != 1 || cola.Barcodes[0].PackSize != 12 || *cola.Barcodes[0].Price != 42000 || !cola.AboveMRP {
		t.Fatalf("cola = %+v", cola)
	}
	var er errResp
	if got := e.do(owner, "POST", base, map[string]any{"name": "Other", "price": 1, "barcode": "8900012"}, &er); got != 409 || er.Field != "barcode" {
		t.Fatalf("barcode of another's pack: %d %+v", got, er)
	}
	if got := e.do(owner, "POST", base, map[string]any{"name": "Other", "price": 1, "barcodes": []map[string]any{{"barcode": "8900001"}}}, &er); got != 409 {
		t.Fatalf("pack barcode of another's product: %d %+v", got, er)
	}
	var scan struct {
		Kind     string
		Quantity float64
		Pack     *struct{ ID string }
		Item     struct{ ID string }
	}
	e.must(200, cashier, "GET", "/stores/"+sid+"/retail/scan?code=8900012", nil, &scan)
	if scan.Kind != "pack" || scan.Quantity != 12 || scan.Item.ID != cola.ID || scan.Pack.ID != cola.Barcodes[0].ID {
		t.Fatalf("scan pack = %+v", scan)
	}
	var page struct{ Total int }
	e.must(200, cashier, "GET", "/stores/"+sid+"/retail/catalog?barcode=8900012", nil, &page)
	if page.Total != 1 {
		t.Fatalf("catalog by pack barcode = %+v", page)
	}

	// Weighing-scale labels: prefix 21, 5-digit PLU, weight in grams.
	e.must(200, owner, "PUT", "/businesses/"+bid+"/retail/settings", map[string]any{"discountApprovalBps": 1000,
		"scale": map[string]any{"prefixes": []string{"21", "22"}, "itemDigits": 5, "embeds": "weight", "decimals": 3}}, nil)
	apples := e.product(owner, bid, map[string]any{"name": "Apples", "unit": "kg", "price": 20000, "plu": "00042"})
	label := ean13("210004201250") // 1.250 kg of PLU 42
	e.must(200, cashier, "GET", "/stores/"+sid+"/retail/scan?code="+label, nil, &scan)
	if scan.Kind != "scale" || scan.Quantity != 1.25 || scan.Item.ID != apples.ID {
		t.Fatalf("scan label = %+v", scan)
	}
	if got := e.do(cashier, "GET", "/stores/"+sid+"/retail/scan?code="+ean13("230004201250"), nil, nil); got != 404 {
		t.Fatalf("unknown prefix: %d", got)
	}
	var s retailSale
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"scanCode": label},
		{"productId": cola.ID, "packId": cola.Barcodes[0].ID, "quantity": 1}, {"scanCode": "8900001"}}, 100000), &s)
	if s.Lines[0].Quantity != 1.25 || s.Lines[0].Gross != 25000 || s.Lines[1].Quantity != 12 || s.Lines[1].Gross != 42000 ||
		s.Lines[1].Pack == nil || s.Lines[1].Pack.Label != "Case of 12" || s.Lines[2].Quantity != 1 || s.Total != 25000+42000+4000 {
		t.Fatalf("sale = %+v", s)
	}
	var inv struct {
		Items []struct{ Quantity float64 }
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/inventory?q=cola", nil, &inv)
	if inv.Items[0].Quantity != -13 {
		t.Fatalf("cola stock = %+v", inv)
	}
	// Price labels: the price printed is what is charged.
	e.must(200, owner, "PUT", "/businesses/"+bid+"/retail/settings", map[string]any{"discountApprovalBps": 1000,
		"scale": map[string]any{"prefixes": []string{"21"}, "itemDigits": 5, "embeds": "price", "decimals": 3}}, nil)
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"scanCode": ean13("210004203000")}}, 3000), &s)
	if s.Lines[0].Gross != 3000 || s.Lines[0].Quantity != 0.15 {
		t.Fatalf("price label = %+v", s.Lines[0])
	}

	// Variants: the parent isn't sold; a variant needs the parent's options.
	var tee struct{ ID string }
	e.must(201, owner, "POST", base, map[string]any{"name": "T-shirt", "price": 50000, "variantOptions": []string{"Size", "Colour"}}, &tee)
	medium := e.product(owner, bid, map[string]any{"name": "T-shirt M red", "price": 50000, "parentId": tee.ID,
		"attributes": map[string]string{"Size": "M", "Colour": "Red"}})
	if got := e.do(owner, "POST", base, map[string]any{"name": "x", "price": 1, "parentId": tee.ID, "attributes": map[string]string{"Fit": "Slim"}}, &er); got != 422 || er.Field != "attributes" {
		t.Fatalf("unknown option: %d %+v", got, er)
	}
	if got := e.do(owner, "POST", base, map[string]any{"name": "x", "price": 1, "parentId": medium.ID, "attributes": map[string]string{"Size": "L"}}, &er); got != 422 || er.Field != "parentId" {
		t.Fatalf("variant of a variant: %d %+v", got, er)
	}
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": tee.ID, "quantity": 1}}, 50000), &er); got != 422 || er.Field != "lines[0].productId" {
		t.Fatalf("selling the parent: %d %+v", got, er)
	}
	var kids struct {
		Items []struct {
			ID         string
			Attributes map[string]string
		}
	}
	e.must(200, cashier, "GET", "/stores/"+sid+"/retail/catalog?parentId="+tee.ID, nil, &kids)
	if len(kids.Items) != 1 || kids.Items[0].Attributes["Size"] != "M" {
		t.Fatalf("variants = %+v", kids)
	}
	if got := e.do(owner, "PUT", base+"/"+tee.ID, map[string]any{"name": "T-shirt", "price": 50000}, &er); got != 422 || er.Field != "variantOptions" {
		t.Fatalf("dropping options in use: %d %+v", got, er)
	}
}

func TestRetailPriceListsPromotionsHeldBills(t *testing.T) {
	e := setup(t)
	owner, cashier := newUser("owner"), newUser("cashier")
	bid, sid := e.newBusiness(owner, true)
	e.must(200, cashier, "GET", "/me", nil, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	var cat struct{ ID string }
	e.must(201, owner, "POST", "/businesses/"+bid+"/retail/categories", map[string]any{"name": "Bath"}, &cat)
	soap := e.product(owner, bid, map[string]any{"name": "Soap", "price": 4000, "categoryId": cat.ID})
	shampoo := e.product(owner, bid, map[string]any{"name": "Shampoo", "price": 20000, "categoryId": cat.ID})
	rice := e.product(owner, bid, map[string]any{"name": "Rice", "unit": "kg", "price": 10000})

	// Price lists: a wholesale customer pays the list price.
	var pl struct {
		ID    string
		Items []struct{ Price int64 }
	}
	e.must(201, owner, "POST", "/businesses/"+bid+"/retail/price-lists", map[string]any{"name": "Wholesale",
		"items": []map[string]any{{"productId": rice.ID, "price": 8500}}}, &pl)
	var cu customerResp
	e.must(201, owner, "POST", "/businesses/"+bid+"/customers", map[string]any{"name": "Hotel Blue"}, &cu)
	if got := e.do(cashier, "PUT", "/businesses/"+bid+"/retail/customers/"+cu.ID+"/price-list", map[string]any{"priceListId": pl.ID}, nil); got != 403 {
		t.Fatalf("cashier assigns a price list: %d", got)
	}
	e.must(200, owner, "PUT", "/businesses/"+bid+"/retail/customers/"+cu.ID+"/price-list", map[string]any{"priceListId": pl.ID}, nil)
	var s retailSale
	sale := cashSale([]map[string]any{{"productId": rice.ID, "quantity": 10}}, 85000)
	sale["customerId"] = cu.ID
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", sale, &s)
	if s.Lines[0].UnitPrice != 8500 || s.Total != 85000 {
		t.Fatalf("wholesale sale = %+v", s)
	}

	// Promotions: buy 2 get 1 on soap; a coupon-only 10% off the bath category; a bundle.
	promos := "/businesses/" + bid + "/retail/promotions"
	var er errResp
	if got := e.do(owner, "POST", promos, map[string]any{"name": "Bad", "kind": "buy_x_get_y"}, &er); got != 422 {
		t.Fatalf("bad promotion: %d", got)
	}
	var b2g1 struct{ ID string }
	e.must(201, owner, "POST", promos, map[string]any{"name": "Soap 2+1", "kind": "buy_x_get_y", "active": true,
		"params": map[string]any{"buyQty": 2, "getQty": 1}, "productIds": []string{soap.ID}}, &b2g1)
	e.must(201, owner, "POST", promos, map[string]any{"name": "Bath 10%", "kind": "discount", "active": true, "couponCode": "bath10",
		"params": map[string]any{"percentBps": 1000}, "categoryIds": []string{cat.ID}}, nil)
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": soap.ID, "quantity": 3},
		{"productId": shampoo.ID, "quantity": 1}}, 32000), &s)
	if s.Lines[0].PromoDiscount != 4000 || s.Lines[0].Promotions[0].ID != b2g1.ID || s.Lines[1].PromoDiscount != 0 || s.Total != 28000 {
		t.Fatalf("buy 2 get 1 = %+v", s)
	}
	with := cashSale([]map[string]any{{"productId": shampoo.ID, "quantity": 1}}, 20000)
	with["couponCodes"] = []string{"BATH10"}
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", with, &s)
	if s.PromoDiscount != 2000 || s.Total != 18000 {
		t.Fatalf("coupon = %+v", s)
	}
	// Ended promotions don't apply.
	e.must(200, owner, "PUT", promos+"/"+b2g1.ID, map[string]any{"name": "Soap 2+1", "kind": "buy_x_get_y", "active": true,
		"params": map[string]any{"buyQty": 2, "getQty": 1}, "productIds": []string{soap.ID}, "endsOn": "2020-01-01"}, nil)
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": soap.ID, "quantity": 3}}, 12000), &s)
	if s.PromoDiscount != 0 || s.Total != 12000 {
		t.Fatalf("ended promotion applied: %+v", s)
	}
	e.must(201, owner, "POST", promos, map[string]any{"name": "Bath combo", "kind": "bundle", "active": true,
		"params": map[string]any{"items": []map[string]any{{"productId": soap.ID, "qty": 1}, {"productId": shampoo.ID, "qty": 1}}, "price": 21000}}, nil)
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": soap.ID, "quantity": 1},
		{"productId": shampoo.ID, "quantity": 1}}, 21000), &s)
	if s.PromoDiscount != 3000 || s.Total != 21000 {
		t.Fatalf("bundle = %+v", s)
	}

	// Held bills: any till of the store recalls one, once.
	var h struct{ ID string }
	cart := map[string]any{"lines": []map[string]any{{"productId": rice.ID, "quantity": 2}}}
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/held-bills", map[string]any{"label": "Lady in red", "cart": cart, "total": 20000}, &h)
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/held-bills", map[string]any{"cart": map[string]any{}}, nil); got != 422 {
		t.Fatalf("empty cart: %d", got)
	}
	var held []struct {
		ID, Label string
		Cart      struct{ Lines []map[string]any }
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/held-bills", nil, &held)
	if len(held) != 1 || held[0].Label != "Lady in red" || len(held[0].Cart.Lines) != 1 {
		t.Fatalf("held = %+v", held)
	}
	e.must(200, owner, "POST", "/stores/"+sid+"/retail/held-bills/"+h.ID+"/recall", nil, nil)
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/held-bills/"+h.ID+"/recall", nil, nil); got != 404 {
		t.Fatalf("recalled twice: %d", got)
	}
	// Finishing a held bill removes it.
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/held-bills", map[string]any{"cart": cart}, &h)
	finish := cashSale([]map[string]any{{"productId": rice.ID, "quantity": 2}}, 20000)
	finish["heldBillId"] = h.ID
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", finish, nil)
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/held-bills", nil, &held)
	if len(held) != 0 {
		t.Fatalf("held after sale = %+v", held)
	}
}

func TestRetailExchange(t *testing.T) {
	e := setup(t)
	owner, cashier := newUser("owner"), newUser("cashier")
	bid, sid := e.newBusiness(owner, true)
	e.must(200, cashier, "GET", "/me", nil, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": cashier.email, "role": "cashier"}, nil)
	shirt := e.product(owner, bid, map[string]any{"name": "Shirt", "price": 10000})
	trousers := e.product(owner, bid, map[string]any{"name": "Trousers", "price": 15000})
	socks := e.product(owner, bid, map[string]any{"name": "Socks", "price": 3000})
	var s retailSale
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/sales", cashSale([]map[string]any{{"productId": shirt.ID, "quantity": 2}}, 20000), &s)

	// One shirt for trousers: the customer pays 50 more. Cashiers need a manager for the return.
	ex := map[string]any{"saleId": s.ID,
		"return": map[string]any{"id": uuid.NewString(), "method": "cash", "lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}},
		"sale":   cashSale([]map[string]any{{"productId": trousers.ID, "quantity": 1}}, 5000)}
	if got := e.do(cashier, "POST", "/stores/"+sid+"/retail/exchanges", ex, nil); got != 403 {
		t.Fatalf("cashier exchange without PIN: %d", got)
	}
	var mgrPin = newUser("manager")
	e.must(200, mgrPin, "GET", "/me", nil, nil)
	e.must(201, owner, "POST", "/stores/"+sid+"/members", map[string]any{"email": mgrPin.email, "role": "manager"}, nil)
	e.must(204, mgrPin, "PUT", "/businesses/"+bid+"/pin", map[string]any{"pin": "2468"}, nil)
	ex["approvalPin"] = "2468"
	var out struct {
		Refund retailRefund
		Sale   retailSale
		Net    int64
	}
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/exchanges", ex, &out)
	if out.Net != 5000 || out.Refund.Amount != 10000 || out.Refund.Credited != 10000 || out.Sale.Total != 15000 ||
		len(out.Sale.Payments) != 2 || out.Sale.Payments[1].Method != "exchange" || out.Sale.Payments[1].Amount != 10000 {
		t.Fatalf("exchange = %+v", out)
	}
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/exchanges", ex, &out) // resent
	if out.Net != 5000 {
		t.Fatalf("resent exchange = %+v", out)
	}
	// The other shirt for socks: 70 back in cash, no payment needed.
	ex2 := map[string]any{"saleId": s.ID, "approvalPin": "2468",
		"return": map[string]any{"id": uuid.NewString(), "method": "cash", "lines": []map[string]any{{"lineId": s.Lines[0].ID, "quantity": 1}}},
		"sale":   map[string]any{"id": uuid.NewString(), "lines": []map[string]any{{"productId": socks.ID, "quantity": 1}}, "payments": []any{}}}
	e.must(201, cashier, "POST", "/stores/"+sid+"/retail/exchanges", ex2, &out)
	if out.Net != -7000 || out.Refund.Credited != 3000 || out.Sale.Total != 3000 {
		t.Fatalf("exchange down = %+v", out)
	}
	var rep struct {
		Total, Refunds, Net int64
		ByMethod            map[string]int64
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/reports/daily", nil, &rep)
	if rep.ByMethod["cash"] != 20000+5000-7000 || rep.ByMethod["exchange"] != 0 || rep.Total != 20000+15000+3000 || rep.Refunds != 20000 {
		t.Fatalf("daily = %+v", rep)
	}
	e.must(200, owner, "GET", "/stores/"+sid+"/retail/sales/"+s.ID, nil, &s)
	if s.Status != "refunded" || len(s.Refunds) != 2 {
		t.Fatalf("original = %+v", s)
	}
}
