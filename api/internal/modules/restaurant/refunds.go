package restaurant

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

// Refunds of paid bills are credit notes with the outlet's own series ("MAIN/CN/00001"). A refund gives back some
// portions of lines (their charges follow in proportion), or an amount spread over the whole bill. Food has been
// eaten: nothing goes back to stock. Every refund needs a manager (can_void) or a manager's PIN, and is audited.

// creditNoteNo formats a credit note number: outlet code / CN / number.
func creditNoteNo(code string, n int64) string { return fmt.Sprintf("%s/CN/%05d", code, n) }

type RefundLineInput struct {
	LineID   string  `json:"lineId"`
	Quantity float64 `json:"quantity"`
}

type RefundInput struct {
	ID string `json:"id"` // a client UUID: the same refund sent again is made once
	// Lines refunds portions of these bill lines; or Amount (minor units) is spread over the bill's lines and charges.
	Lines  []RefundLineInput `json:"lines"`
	Amount int64             `json:"amount"`
	// cash | card | upi | other: money back; account: off what the customer owes; points: back to their points;
	// voucher: back on the voucher the bill was paid with (or, with storeCredit, a new store-credit voucher).
	Method          string `json:"method"`
	Reason          string `json:"reason"` // required
	ApprovalPin     string `json:"approvalPin"`
	StoreCredit     bool   `json:"storeCredit"`
	StoreCreditDays int    `json:"storeCreditDays"` // 0 = no expiry
}

var refundMethods = map[string]bool{"cash": true, "card": true, "upi": true, "account": true, "points": true, "voucher": true, "other": true}

func (in *RefundInput) clean() error {
	if !apperr.IsUUID(in.ID) {
		return apperr.Invalidf("id", "a UUID made by the client")
	}
	in.ID = strings.ToLower(in.ID)
	if in.StoreCredit {
		in.Method = "voucher"
	}
	if !refundMethods[in.Method] {
		return apperr.Invalidf("method", "cash, card, upi, account, points, voucher or other")
	}
	if in.StoreCreditDays < 0 || in.StoreCreditDays > 3650 {
		return apperr.Invalidf("storeCreditDays", "0–3650 (0 = no expiry)")
	}
	switch {
	case len(in.Lines) > 0 && in.Amount != 0:
		return apperr.Invalidf("amount", "refund lines or an amount, not both")
	case len(in.Lines) == 0 && in.Amount <= 0:
		return apperr.Invalidf("lines", "choose what to refund, or an amount")
	case len(in.Lines) > 200:
		return apperr.Invalidf("lines", "too many")
	}
	reason, err := cleanText("reason", in.Reason, 300)
	if err != nil {
		return err
	}
	if reason == "" {
		return apperr.Invalidf("reason", "say why")
	}
	in.Reason = reason
	return nil
}

// RefundLine is what a credit note gives back of one bill line or charge.
type RefundLine struct {
	LineID     *string      `json:"lineId"`
	ChargeKind *string      `json:"chargeKind"` // service | packaging
	Name       string       `json:"name"`
	TaxCode    string       `json:"taxCode"`
	Quantity   float64      `json:"quantity"` // 0: a share of an amount refund
	Amount     int64        `json:"amount"`
	Taxable    int64        `json:"taxable"`
	Tax        int64        `json:"tax"`
	Components []tax.Amount `json:"components"`
}

type Refund struct {
	ID           string       `json:"id"`
	OrderID      string       `json:"orderId"`
	OrderNo      string       `json:"orderNo"`
	InvoiceNo    string       `json:"invoiceNo"` // the bill refunded
	Number       int64        `json:"number"`
	CreditNoteNo string       `json:"creditNoteNo"`
	Amount       int64        `json:"amount"` // tax and round-off included
	Taxable      int64        `json:"taxable"`
	Tax          int64        `json:"tax"`
	RoundOff     int64        `json:"roundOff"`
	Method       string       `json:"method"`
	VoucherCode  string       `json:"voucherCode"` // store credit issued, or the voucher refilled: print it
	Reason       string       `json:"reason"`
	UserName     string       `json:"userName"`
	ApproverName string       `json:"approverName"`
	Customer     Customer     `json:"customer"`
	TaxSummary   []tax.Amount `json:"taxSummary"`
	Lines        []RefundLine `json:"lines"`
	CreatedAt    time.Time    `json:"createdAt"`
}

// RefundRef is a credit note listed on its order.
type RefundRef struct {
	ID           string    `json:"id"`
	CreditNoteNo string    `json:"creditNoteNo"`
	Amount       int64     `json:"amount"`
	Method       string    `json:"method"`
	Reason       string    `json:"reason"`
	CreatedAt    time.Time `json:"createdAt"`
}

func loadRefundRefs(ctx context.Context, q querier, list []Order, idx map[string]int, ids []string) error {
	rows, err := q.Query(ctx, `SELECT r.order_id, r.id, st.code, r.number, r.amount, r.method, r.reason, r.created_at
		FROM restaurant_refunds r JOIN stores st ON st.id = r.store_id WHERE r.order_id = ANY($1::uuid[]) ORDER BY r.order_id, r.number`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var oid, code string
		var n int64
		var r RefundRef
		if err := rows.Scan(&oid, &r.ID, &code, &n, &r.Amount, &r.Method, &r.Reason, &r.CreatedAt); err != nil {
			return err
		}
		r.CreditNoteNo = creditNoteNo(code, n)
		list[idx[oid]].Refunds = append(list[idx[oid]].Refunds, r)
	}
	return rows.Err()
}

// refundUnit is a bill line or a charge, with what is left of it to refund.
type refundUnit struct {
	lineID, chargeKind  *string
	name, taxCode       string
	qty, refundedQty    int64 // lines only
	total, tax, taxable int64 // as billed
	comps               []tax.Amount
	// Left after earlier credit notes.
	leftTotal, leftTax, leftTaxable int64
	leftComps                       []tax.Amount
}

func (u *refundUnit) key() string {
	if u.lineID != nil {
		return "l:" + *u.lineID
	}
	return "c:" + *u.chargeKind
}

// take is a refund of amount a (≤ what is left) of the unit: its tax and components in proportion, exactly what is
// left when a is all of it (so refunds never drift by rounding).
func (u *refundUnit) take(a int64, m int64) RefundLine {
	l := RefundLine{LineID: u.lineID, ChargeKind: u.chargeKind, Name: u.name, TaxCode: u.taxCode, Quantity: qty.FromMilli(m),
		Amount: a, Components: []tax.Amount{}}
	if a >= u.leftTotal {
		l.Amount, l.Tax, l.Taxable = u.leftTotal, u.leftTax, u.leftTaxable
		l.Components = append(l.Components, u.leftComps...)
	} else if u.leftTotal > 0 {
		l.Tax = money.DivRound(u.leftTax*a, u.leftTotal)
		if u.leftTax+u.leftTaxable == u.leftTotal {
			l.Taxable = a - l.Tax
		} else {
			l.Taxable = money.DivRound(u.leftTaxable*a, u.leftTotal)
		}
		var sum int64
		for i, c := range u.leftComps {
			v := money.DivRound(c.Amount*a, u.leftTotal)
			if i == len(u.leftComps)-1 {
				v = l.Tax - sum // the components add up to the tax
			}
			sum += v
			l.Components = append(l.Components, tax.Amount{Name: c.Name, RateBps: c.RateBps, Amount: v})
		}
	}
	return l
}

// minus takes amounts off components by name and rate.
func minus(comps, done []tax.Amount) []tax.Amount {
	out := make([]tax.Amount, len(comps))
	copy(out, comps)
	for _, d := range done {
		for i := range out {
			if out[i].Name == d.Name && out[i].RateBps == d.RateBps {
				out[i].Amount -= d.Amount
				break
			}
		}
	}
	return out
}

// Refund refunds part or all of a paid bill as a credit note. The billing counter starts it; a manager (can_void)
// or a manager's PIN approves it; it is audited. Money goes back by the method (cash, card, upi, other; account off
// the customer's dues; points; the voucher it was paid with or new store credit) and into the caller's shift; points
// earned on the refunded share are taken back. B2B credit notes are e-invoiced after the commit.
func (s *Service) Refund(ctx context.Context, userID, storeID, orderID string, in RefundInput) (Refund, error) {
	if err := s.biz.RequireStore(ctx, userID, CanSettle, storeID); err != nil {
		return Refund{}, err
	}
	if !apperr.IsUUID(orderID) {
		return Refund{}, apperr.ErrNotFound
	}
	orderID = strings.ToLower(orderID)
	if err := in.clean(); err != nil {
		return Refund{}, err
	}
	approver, err := s.biz.Approve(ctx, userID, storeID, CanVoid, in.ApprovalPin)
	if err != nil {
		return Refund{}, err
	}
	if r, err := s.refund(ctx, storeID, in.ID); err == nil {
		if r.OrderID != orderID {
			return Refund{}, &apperr.Conflict{Field: "id", Message: "this refund ID is already used"}
		}
		return r, nil // resent
	} else if !errors.Is(err, apperr.ErrNotFound) {
		return Refund{}, err
	}
	var bid string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		bid, err = s.refundTx(ctx, tx, userID, storeID, orderID, approver, &in)
		return err
	})
	if pk, ok := apperr.UniqueViolation(err); ok && pk == "restaurant_refunds_pkey" {
		if r, gerr := s.refund(ctx, storeID, in.ID); gerr == nil && r.OrderID == orderID {
			return r, nil
		}
		return Refund{}, &apperr.Conflict{Field: "id", Message: "this refund ID is already used"}
	}
	if err != nil {
		return Refund{}, err
	}
	if doc, err := s.document(ctx, bid, in.ID); err == nil {
		if _, err := s.biz.RegisterEInvoice(ctx, storeID, userID, doc); err != nil {
			slog.Warn("restaurant credit note e-invoice", "refund", in.ID, "err", err)
		}
	}
	return s.refund(ctx, storeID, in.ID)
}

func (s *Service) refundTx(ctx context.Context, tx pgx.Tx, userID, storeID, orderID, approver string, in *RefundInput) (string, error) {
	var bid, code, status, typ string
	var customerID *string
	var total, refunded, roundOff int64
	var invoice *int64
	var inclusive bool
	err := tx.QueryRow(ctx, `SELECT o.business_id, st.code, o.status, o.type, o.customer_id, o.total, o.refunded, o.round_off, o.invoice_no,
		COALESCE(o.prices_include_tax, b.prices_include_tax)
		FROM restaurant_orders o JOIN stores st ON st.id = o.store_id JOIN businesses b ON b.id = o.business_id
		WHERE o.id = $1 AND o.store_id = $2 FOR UPDATE OF o`, orderID, storeID).
		Scan(&bid, &code, &status, &typ, &customerID, &total, &refunded, &roundOff, &invoice, &inclusive)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", apperr.ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if typ == "online" {
		return "", apperr.Invalidf("type", "online orders are refunded by the platform")
	}
	if status != "paid" {
		return "", apperr.Invalidf("status", "only paid bills are refunded (cancel or void a running order)")
	}
	if (in.Method == "account" || in.Method == "points") && customerID == nil {
		return "", apperr.Invalidf("method", "this bill has no customer")
	}
	// How the bill was paid: points and vouchers go back where they came from; the rest was money spent (loyalty).
	var paidPoints, paidVoucher int64
	var billVoucher string
	if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(amount) FILTER (WHERE method = 'points'), 0),
		COALESCE(sum(amount) FILTER (WHERE method = 'voucher'), 0), COALESCE(min(reference) FILTER (WHERE method = 'voucher'), '')
		FROM restaurant_payments WHERE order_id = $1`, orderID).Scan(&paidPoints, &paidVoucher, &billVoucher); err != nil {
		return "", err
	}
	if in.Method == "points" && paidPoints == 0 {
		return "", apperr.Invalidf("method", "this bill wasn't paid with points")
	}
	if in.Method == "voucher" && !in.StoreCredit && billVoucher == "" {
		return "", apperr.Invalidf("method", "this bill wasn't paid with a voucher: give store credit instead")
	}

	units, err := refundUnits(ctx, tx, orderID, inclusive)
	if err != nil {
		return "", err
	}
	var roundGiven bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM restaurant_refunds WHERE order_id = $1 AND round_off <> 0)`, orderID).
		Scan(&roundGiven); err != nil {
		return "", err
	}
	roundLeft := roundOff
	if roundGiven {
		roundLeft = 0
	}
	var out []RefundLine
	var refundRound int64
	byLine := map[string]*refundUnit{}
	var lines, charges []*refundUnit
	var leftLines, leftAll int64
	for _, u := range units {
		if u.lineID != nil {
			byLine[*u.lineID] = u
			lines = append(lines, u)
			leftLines += u.leftTotal
		} else {
			charges = append(charges, u)
		}
		leftAll += u.leftTotal
	}
	if leftAll+roundLeft <= 0 {
		return "", apperr.Invalidf("status", "this bill has been refunded in full")
	}
	refundQty := map[string]int64{}
	if len(in.Lines) > 0 {
		// Portions of lines; the charges follow in proportion to the food refunded.
		var food int64
		for i, rl := range in.Lines {
			f := fmt.Sprintf("lines[%d]", i)
			id := strings.ToLower(rl.LineID)
			u, ok := byLine[id]
			if !ok || refundQty[id] > 0 {
				return "", apperr.Invalidf(f+".lineId", "not a line of this bill (or listed twice)")
			}
			m, ok := qty.ToMilli(rl.Quantity)
			if !ok || m <= 0 {
				return "", apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
			}
			if u.refundedQty+m > u.qty || u.leftTotal <= 0 {
				return "", apperr.Invalidf(f+".quantity", fmt.Sprintf("only %v left to refund", qty.FromMilli(max(u.qty-u.refundedQty, 0))))
			}
			refundQty[id] = m
			a := min(money.DivRound(u.total*(u.refundedQty+m), u.qty)-money.DivRound(u.total*u.refundedQty, u.qty), u.leftTotal)
			if u.refundedQty+m == u.qty {
				a = u.leftTotal
			}
			l := u.take(a, m)
			food += l.Amount
			out = append(out, l)
		}
		allFood := food == leftLines
		for _, c := range charges {
			if c.leftTotal <= 0 {
				continue
			}
			a := c.leftTotal
			if !allFood && leftLines > 0 {
				a = min(money.DivRound(c.leftTotal*food, leftLines), c.leftTotal)
			}
			if a > 0 {
				out = append(out, c.take(a, 0))
			}
		}
		var given int64
		for _, l := range out {
			given += l.Amount
		}
		if given == leftAll {
			refundRound = roundLeft
		}
	} else {
		// An amount, spread over what is left of every line and charge.
		left := leftAll + roundLeft
		switch {
		case in.Amount > left:
			return "", apperr.Invalidf("amount", fmt.Sprintf("only %d is left to refund", left))
		case in.Amount == left:
			refundRound = roundLeft
			for _, u := range units {
				if u.leftTotal > 0 {
					out = append(out, u.take(u.leftTotal, 0))
				}
			}
		case in.Amount > leftAll:
			return "", apperr.Invalidf("amount", fmt.Sprintf("refund %d or less, or all %d", leftAll, left))
		default:
			var spread int64
			var last *refundUnit
			for _, u := range units {
				if u.leftTotal > 0 {
					last = u
				}
			}
			for _, u := range units {
				if u.leftTotal <= 0 {
					continue
				}
				a := money.DivRound(u.leftTotal*in.Amount, leftAll)
				if u == last {
					a = in.Amount - spread
				}
				a = max(min(a, u.leftTotal), 0)
				spread += a
				if a > 0 {
					out = append(out, u.take(a, 0))
				}
			}
		}
	}
	var amount, taxSum, taxable int64
	for _, l := range out {
		amount += l.Amount
		taxSum += l.Tax
		taxable += l.Taxable
	}
	amount += refundRound
	if amount <= 0 {
		return "", apperr.Invalidf("lines", "nothing left to refund")
	}

	number, err := nextNumber(ctx, tx, storeID, "next_credit_note_no")
	if err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO restaurant_refunds (id, order_id, store_id, business_id, number, amount, taxable, tax, round_off,
		method, reason, user_id, approved_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
		in.ID, orderID, storeID, bid, number, amount, taxable, taxSum, refundRound, in.Method, in.Reason, userID, nullable(approver)); err != nil {
		return "", err
	}
	for i, l := range out {
		m, _ := qty.ToMilli(l.Quantity)
		comps, _ := json.Marshal(l.Components)
		if _, err := tx.Exec(ctx, `INSERT INTO restaurant_refund_lines (refund_id, position, line_id, charge_kind, name, tax_code, quantity_milli,
			amount, taxable, tax, components) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
			in.ID, i, l.LineID, l.ChargeKind, l.Name, l.TaxCode, m, l.Amount, l.Taxable, l.Tax, comps); err != nil {
			return "", err
		}
	}
	for id, m := range refundQty {
		if _, err := tx.Exec(ctx, `UPDATE restaurant_order_lines SET refunded_quantity_milli = refunded_quantity_milli + $2 WHERE id = $1`,
			id, m); err != nil {
			return "", err
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE restaurant_orders SET refunded = refunded + $2, updated_at = now() WHERE id = $1`, orderID, amount); err != nil {
		return "", err
	}

	noteNo := creditNoteNo(code, number)
	billNo := "the bill"
	if invoice != nil {
		billNo = invoiceNo(code, *invoice)
	}
	if in.Method == "account" {
		if err := s.biz.CreditCustomer(ctx, tx, bid, *customerID, business.Entry{StoreID: storeID, Amount: amount, Method: "account",
			RefModule: ID, RefID: in.ID, RefNo: noteNo, Note: in.Reason, UserID: userID}); err != nil {
			return "", err
		}
	}
	if in.Method == "points" && amount > paidPoints {
		return "", apperr.Invalidf("method", fmt.Sprintf("only %d was paid with points: give the rest back another way", paidPoints))
	}
	if in.Method == "voucher" {
		use := business.VoucherUse{StoreID: storeID, UserID: userID, RefModule: ID, RefID: in.ID, RefNo: noteNo}
		var v business.Voucher
		if in.StoreCredit {
			sc := business.StoreCredit{ValidDays: in.StoreCreditDays, VoucherUse: use}
			if customerID != nil {
				sc.CustomerID = *customerID
			}
			v, err = s.biz.IssueStoreCredit(ctx, tx, bid, amount, sc)
		} else {
			v, err = s.biz.RefundToVoucher(ctx, tx, bid, billVoucher, amount, use)
		}
		if err != nil {
			return "", err
		}
		if _, err := tx.Exec(ctx, `UPDATE restaurant_refunds SET voucher_code = $2 WHERE id = $1`, in.ID, v.Code); err != nil {
			return "", err
		}
	}
	if customerID != nil {
		pr := business.PointsRefund{OrigRefID: orderID, PointsEntry: business.PointsEntry{StoreID: storeID, UserID: userID,
			RefModule: ID, RefID: in.ID, RefNo: noteNo, Note: in.Reason}}
		if spend := total - paidPoints - paidVoucher; spend > 0 && total > 0 {
			pr.Spend = money.DivRound(amount*spend, total)
		}
		if in.Method == "points" {
			pr.Redeemed = amount
		}
		if err := s.biz.RefundPoints(ctx, tx, bid, *customerID, pr); err != nil {
			return "", err
		}
	}
	if err := s.biz.RecordPayment(ctx, tx, business.Payment{StoreID: storeID, UserID: userID, Kind: "refund", Method: in.Method,
		Amount: -amount, RefModule: ID, RefID: in.ID, Note: noteNo}); err != nil {
		return "", err
	}
	return bid, s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: bid, StoreID: storeID, UserID: userID, ApprovedBy: approver,
		Action: "restaurant.refund", RefModule: ID, RefID: in.ID, Amount: amount,
		Detail: fmt.Sprintf("%s refunds %s: %s", noteNo, billNo, in.Reason)})
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// refundUnits loads a paid bill's live lines and charges with what earlier credit notes left of them.
func refundUnits(ctx context.Context, q querier, orderID string, inclusive bool) ([]*refundUnit, error) {
	var units []*refundUnit
	rows, err := q.Query(ctx, `SELECT l.id, l.name, l.tax_code, l.quantity_milli, l.refunded_quantity_milli, l.unit_price, l.discount,
		l.taxable, l.tax, l.total, l.tax_components, l.tax_rate_bps, l.tax_rate
		FROM restaurant_order_lines l WHERE l.order_id = $1 AND NOT l.voided ORDER BY l.position`, orderID)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		u := &refundUnit{}
		var id string
		var price, discount int64
		var taxable, tx, total *int64
		var comps, rate []byte
		var bps int
		if err := rows.Scan(&id, &u.name, &u.taxCode, &u.qty, &u.refundedQty, &price, &discount, &taxable, &tx, &total, &comps, &bps, &rate); err != nil {
			rows.Close()
			return nil, err
		}
		u.lineID = &id
		if taxable != nil && comps != nil {
			u.taxable, u.tax, u.total = *taxable, *tx, *total
			_ = json.Unmarshal(comps, &u.comps)
		} else { // lines from before tax components were stored
			r := tax.Compute(qty.Amount(price, u.qty)-discount, lineRate(bps, rate), inclusive, false)
			u.taxable, u.tax, u.total, u.comps = r.Taxable, r.Tax, r.Total, r.Components
		}
		units = append(units, u)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows, err = q.Query(ctx, `SELECT kind, name, tax_code, taxable, tax, total, tax_components FROM restaurant_order_charges
		WHERE order_id = $1 ORDER BY kind DESC`, orderID)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		u := &refundUnit{}
		var kind string
		var comps []byte
		if err := rows.Scan(&kind, &u.name, &u.taxCode, &u.taxable, &u.tax, &u.total, &comps); err != nil {
			rows.Close()
			return nil, err
		}
		u.chargeKind = &kind
		_ = json.Unmarshal(comps, &u.comps)
		units = append(units, u)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// What earlier credit notes gave back of each.
	done := map[string]*RefundLine{}
	rows, err = q.Query(ctx, `SELECT rl.line_id, rl.charge_kind, rl.amount, rl.taxable, rl.tax, rl.components FROM restaurant_refund_lines rl
		JOIN restaurant_refunds r ON r.id = rl.refund_id WHERE r.order_id = $1`, orderID)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var l RefundLine
		var comps []byte
		if err := rows.Scan(&l.LineID, &l.ChargeKind, &l.Amount, &l.Taxable, &l.Tax, &comps); err != nil {
			rows.Close()
			return nil, err
		}
		_ = json.Unmarshal(comps, &l.Components)
		k := (&refundUnit{lineID: l.LineID, chargeKind: l.ChargeKind}).key()
		if d, ok := done[k]; ok {
			d.Amount += l.Amount
			d.Taxable += l.Taxable
			d.Tax += l.Tax
			d.Components = tax.Add(d.Components, l.Components)
		} else {
			done[k] = &l
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, u := range units {
		u.leftTotal, u.leftTax, u.leftTaxable, u.leftComps = u.total, u.tax, u.taxable, u.comps
		if d, ok := done[u.key()]; ok {
			u.leftTotal -= d.Amount
			u.leftTax -= d.Tax
			u.leftTaxable -= d.Taxable
			u.leftComps = minus(u.comps, d.Components)
		}
	}
	return units, nil
}

const refundSelect = `SELECT r.id, r.order_id, o.number, st.code, o.invoice_no, r.number, r.amount, r.taxable, r.tax, r.round_off, r.method,
	r.voucher_code, r.reason, COALESCE(NULLIF(u.name, ''), u.email, ''), COALESCE(NULLIF(a.name, ''), a.email, ''),
	o.customer_name, o.customer_phone, o.customer_address, COALESCE(cu.tax_id, ''), COALESCE(cu.region, ''), r.created_at
	FROM restaurant_refunds r JOIN restaurant_orders o ON o.id = r.order_id JOIN stores st ON st.id = r.store_id
	LEFT JOIN customers cu ON cu.id = o.customer_id LEFT JOIN users u ON u.id = r.user_id LEFT JOIN users a ON a.id = r.approved_by`

func (s *Service) refunds(ctx context.Context, where string, args ...any) ([]Refund, error) {
	rows, err := s.pool.Query(ctx, refundSelect+` WHERE `+where+` ORDER BY r.created_at DESC LIMIT 200`, args...)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Refund, error) {
		var r Refund
		var code string
		var orderNo int64
		var invoice *int64
		err := row.Scan(&r.ID, &r.OrderID, &orderNo, &code, &invoice, &r.Number, &r.Amount, &r.Taxable, &r.Tax, &r.RoundOff, &r.Method,
			&r.VoucherCode, &r.Reason, &r.UserName, &r.ApproverName, &r.Customer.Name, &r.Customer.Phone, &r.Customer.Address,
			&r.Customer.TaxID, &r.Customer.Region, &r.CreatedAt)
		r.OrderNo, r.CreditNoteNo = fmt.Sprintf("%s-%04d", code, orderNo), creditNoteNo(code, r.Number)
		if invoice != nil {
			r.InvoiceNo = invoiceNo(code, *invoice)
		}
		r.Lines, r.TaxSummary = []RefundLine{}, []tax.Amount{}
		return r, err
	})
	if err != nil || len(list) == 0 {
		return list, err
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i, r := range list {
		idx[r.ID], ids[i] = i, r.ID
	}
	lrows, err := s.pool.Query(ctx, `SELECT refund_id, line_id, charge_kind, name, tax_code, quantity_milli, amount, taxable, tax, components
		FROM restaurant_refund_lines WHERE refund_id = ANY($1::uuid[]) ORDER BY refund_id, position`, ids)
	if err != nil {
		return nil, err
	}
	defer lrows.Close()
	for lrows.Next() {
		var rid string
		var l RefundLine
		var m int64
		var comps []byte
		if err := lrows.Scan(&rid, &l.LineID, &l.ChargeKind, &l.Name, &l.TaxCode, &m, &l.Amount, &l.Taxable, &l.Tax, &comps); err != nil {
			return nil, err
		}
		l.Quantity, l.Components = qty.FromMilli(m), []tax.Amount{}
		_ = json.Unmarshal(comps, &l.Components)
		r := &list[idx[rid]]
		r.Lines = append(r.Lines, l)
		r.TaxSummary = tax.Add(r.TaxSummary, l.Components)
	}
	return list, lrows.Err()
}

func (s *Service) refund(ctx context.Context, storeID, id string) (Refund, error) {
	list, err := s.refunds(ctx, `r.id = $1 AND r.store_id = $2`, id, storeID)
	if err != nil {
		return Refund{}, err
	}
	if len(list) == 0 {
		return Refund{}, apperr.ErrNotFound
	}
	return list[0], nil
}

// Refunds lists an outlet's credit notes of a day (date "" = today), or of one order.
func (s *Service) Refunds(ctx context.Context, userID, storeID, date, orderID string) ([]Refund, error) {
	if err := s.biz.RequireStore(ctx, userID, CanSettle, storeID); err != nil {
		return nil, err
	}
	if orderID != "" {
		if !apperr.IsUUID(orderID) {
			return []Refund{}, nil
		}
		return s.refunds(ctx, `r.store_id = $1 AND r.order_id = $2`, storeID, strings.ToLower(orderID))
	}
	from, to, _, err := s.day(ctx, storeID, date)
	if err != nil {
		return nil, err
	}
	return s.refunds(ctx, `r.store_id = $1 AND r.created_at >= $2 AND r.created_at < $3`, storeID, from, to)
}

// CreditNote is a refund with the seller's details, for printing.
type CreditNote struct {
	Refund   Refund             `json:"refund"`
	Seller   InvoiceSeller      `json:"seller"`
	EInvoice *business.EInvoice `json:"eInvoice"`
}

// CreditNote returns one credit note of the outlet, with who it is from.
func (s *Service) CreditNote(ctx context.Context, userID, storeID, id string) (CreditNote, error) {
	if err := s.biz.RequireStore(ctx, userID, CanSettle, storeID); err != nil {
		return CreditNote{}, err
	}
	if !apperr.IsUUID(id) {
		return CreditNote{}, apperr.ErrNotFound
	}
	r, err := s.refund(ctx, storeID, strings.ToLower(id))
	if err != nil {
		return CreditNote{}, err
	}
	se, err := s.biz.Seller(ctx, s.pool, storeID)
	if err != nil {
		return CreditNote{}, err
	}
	e, err := s.biz.EInvoiceFor(ctx, s.pool, se.ID, ID, r.ID)
	if err != nil {
		return CreditNote{}, err
	}
	return CreditNote{Refund: r, EInvoice: e, Seller: InvoiceSeller{Name: se.Name, LegalName: se.LegalName, TaxID: se.TaxID,
		TaxIDLabel: se.TaxIDLabel, Region: se.Region, Address: se.Address, FoodLicence: se.FoodLicence, StoreName: se.StoreName,
		Currency: se.Currency}}, nil
}
