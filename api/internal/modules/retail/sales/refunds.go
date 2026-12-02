package sales

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/stock"
	"github.com/muhsinmoosa/pos/api/internal/money"
	"github.com/muhsinmoosa/pos/api/internal/qty"
	"github.com/muhsinmoosa/pos/api/internal/tax"
)

type RefundLineInput struct {
	LineID   string  `json:"lineId"`
	Quantity float64 `json:"quantity"`
}

type RefundInput struct {
	ID          string            `json:"id"`
	Lines       []RefundLineInput `json:"lines"`
	Method      string            `json:"method"` // "account" takes it off what the customer owes
	Reason      string            `json:"reason"`
	Restock     *bool             `json:"restock"`
	ApprovalPin string            `json:"approvalPin"` // a manager's PIN when the caller may not refund
	// Give it back as store credit (a new voucher; method becomes "voucher") instead of money.
	StoreCredit     bool `json:"storeCredit"`
	StoreCreditDays int  `json:"storeCreditDays"` // 0 = no expiry
}

func (in *RefundInput) clean() error {
	if !apperr.IsUUID(in.ID) {
		return apperr.Invalidf("id", "a UUID made by the client")
	}
	in.ID = strings.ToLower(in.ID)
	if in.StoreCredit {
		in.Method = "voucher"
	}
	if !methods[in.Method] {
		return apperr.Invalidf("method", "cash, card, upi, account, points, voucher or other")
	}
	if in.StoreCreditDays < 0 || in.StoreCreditDays > 3650 {
		return apperr.Invalidf("storeCreditDays", "0–3650 (0 = no expiry)")
	}
	if len(in.Lines) == 0 || len(in.Lines) > maxLines {
		return apperr.Invalidf("lines", "choose what to refund")
	}
	in.Reason = strings.TrimSpace(in.Reason)
	if utf8.RuneCountInString(in.Reason) > 300 {
		return apperr.Invalidf("reason", "too long")
	}
	return nil
}

// share is the part of amount for refunding `part` of `whole` after `done` was already refunded. Working from
// cumulative shares means the last refund of a line returns exactly what is left (no rounding drift).
func share(amount, whole, done, part int64) int64 {
	return money.DivRound(amount*(done+part), whole) - money.DivRound(amount*done, whole)
}

// Refund returns some or all of a sale's items. Managers and business owners/admins refund; anyone else needs a
// manager's PIN. Every refund is in the audit log.
func (s *Service) Refund(ctx context.Context, userID, storeID, saleID string, in RefundInput) (Refund, error) {
	approver, err := s.biz.Approve(ctx, userID, storeID, perm.CanRefund, in.ApprovalPin)
	if err != nil {
		return Refund{}, err
	}
	if !apperr.IsUUID(saleID) {
		return Refund{}, apperr.ErrNotFound
	}
	saleID = strings.ToLower(saleID)
	if err := in.clean(); err != nil {
		return Refund{}, err
	}
	if r, err := s.refund(ctx, in.ID); err == nil {
		if r.SaleID != saleID {
			return Refund{}, &apperr.Conflict{Field: "id", Message: "this refund ID is already used"}
		}
		return r, nil // resent
	} else if !errors.Is(err, apperr.ErrNotFound) {
		return Refund{}, err
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		_, err := s.refundTx(ctx, tx, userID, storeID, saleID, approver, &in, 0)
		return err
	})
	if pk, ok := apperr.UniqueViolation(err); ok && pk == "retail_refunds_pkey" {
		if r, gerr := s.refund(ctx, in.ID); gerr == nil && r.SaleID == saleID {
			return r, nil
		}
		return Refund{}, &apperr.Conflict{Field: "id", Message: "this refund ID is already used"}
	}
	if err != nil {
		return Refund{}, err
	}
	r, err := s.refund(ctx, in.ID)
	if err == nil {
		if bid, berr := s.biz.StoreBusiness(ctx, storeID); berr == nil {
			s.registerEInvoice(ctx, userID, storeID, bid, r.ID)
		}
	}
	return r, err
}

// refundTx records a refund inside a transaction and returns its amount. Up to creditCap of it is credited to an
// exchange's new sale; the rest is paid back by the refund's method.
func (s *Service) refundTx(ctx context.Context, tx pgx.Tx, userID, storeID, saleID, approver string, in *RefundInput, creditCap int64) (int64, error) {
	restock := in.Restock == nil || *in.Restock
	var businessID, code string
	var customerID *string
	var roundOff, saleNo int64
	err := tx.QueryRow(ctx, `SELECT st.business_id, st.code, s.customer_id, s.round_off, s.number FROM retail_sales s JOIN stores st ON st.id = s.store_id
		WHERE s.id = $1 AND s.store_id = $2 FOR UPDATE OF s`, saleID, storeID).Scan(&businessID, &code, &customerID, &roundOff, &saleNo)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, apperr.ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	if (in.Method == "account" || in.Method == "points") && customerID == nil {
		return 0, apperr.Invalidf("method", "this sale has no customer")
	}
	// How the sale was paid: points and vouchers go back where they came from; the rest was money "spent" (loyalty).
	var saleTotal, paidPoints, paidVoucher, paidExchange int64
	var saleVoucher string
	if err := tx.QueryRow(ctx, `SELECT s.total, COALESCE(sum(p.amount) FILTER (WHERE p.method = 'points'), 0),
		COALESCE(sum(p.amount) FILTER (WHERE p.method = 'voucher'), 0), COALESCE(sum(p.amount) FILTER (WHERE p.method = 'exchange'), 0),
		COALESCE(min(p.voucher_code) FILTER (WHERE p.method = 'voucher'), '')
		FROM retail_sales s LEFT JOIN retail_sale_payments p ON p.sale_id = s.id WHERE s.id = $1 GROUP BY s.total`, saleID).
		Scan(&saleTotal, &paidPoints, &paidVoucher, &paidExchange, &saleVoucher); err != nil {
		return 0, err
	}
	if in.Method == "points" && paidPoints == 0 {
		return 0, apperr.Invalidf("method", "this sale wasn't paid with points")
	}
	if in.Method == "voucher" && !in.StoreCredit && saleVoucher == "" {
		return 0, apperr.Invalidf("method", "this sale wasn't paid with a voucher: give store credit instead")
	}
	type lineRow struct {
		productID                          string
		qty, refunded, total, tax, taxable int64
		comps                              []tax.Amount
		batch                              *string
	}
	lines := map[string]lineRow{}
	rows, err := tx.Query(ctx, `SELECT l.id, l.product_id, l.quantity_milli, l.refunded_quantity_milli, l.total, l.tax, l.taxable,
		l.tax_components, (SELECT b.batch_id::text FROM retail_sale_line_batches b WHERE b.line_id = l.id LIMIT 1)
		FROM retail_sale_lines l WHERE l.sale_id = $1`, saleID)
	if err != nil {
		return 0, err
	}
	for rows.Next() {
		var id string
		var l lineRow
		if err := rows.Scan(&id, &l.productID, &l.qty, &l.refunded, &l.total, &l.tax, &l.taxable, &l.comps, &l.batch); err != nil {
			rows.Close()
			return 0, err
		}
		lines[id] = l
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	number, err := stock.Next(ctx, tx, storeID, "refund")
	if err != nil {
		return 0, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO retail_refunds (id, sale_id, amount, tax, method, reason, restock, user_id, number, approved_by)
		VALUES ($1, $2, 0, 0, $3, $4, $5, $6, $7, $8)`, in.ID, saleID, in.Method, in.Reason, restock, userID, number, nullable(approver)); err != nil {
		return 0, err
	}
	var amount, taxSum, taxable int64
	seen := map[string]bool{}
	for i, rl := range in.Lines {
		f := fmt.Sprintf("lines[%d]", i)
		id := strings.ToLower(rl.LineID)
		l, ok := lines[id]
		if !ok || seen[id] {
			return 0, apperr.Invalidf(f+".lineId", "not a line of this sale (or listed twice)")
		}
		seen[id] = true
		m, ok := qty.ToMilli(rl.Quantity)
		if !ok || m <= 0 {
			return 0, apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
		}
		if l.refunded+m > l.qty {
			return 0, apperr.Invalidf(f+".quantity", fmt.Sprintf("only %v left to refund", qty.FromMilli(l.qty-l.refunded)))
		}
		a := share(l.total, l.qty, l.refunded, m)
		t := share(l.tax, l.qty, l.refunded, m)
		tb := share(l.taxable, l.qty, l.refunded, m)
		comps := make([]tax.Amount, len(l.comps))
		for k, c := range l.comps {
			comps[k] = tax.Amount{Name: c.Name, RateBps: c.RateBps, Amount: share(c.Amount, l.qty, l.refunded, m)}
		}
		amount += a
		taxSum += t
		taxable += tb
		if _, err := tx.Exec(ctx, `INSERT INTO retail_refund_lines (refund_id, line_id, quantity_milli, amount, tax, taxable, components)
			VALUES ($1, $2, $3, $4, $5, $6, $7)`, in.ID, id, m, a, t, tb, comps); err != nil {
			return 0, err
		}
		if _, err := tx.Exec(ctx, `UPDATE retail_sale_lines SET refunded_quantity_milli = refunded_quantity_milli + $2 WHERE id = $1`, id, m); err != nil {
			return 0, err
		}
		if restock {
			mv := stock.Move{StoreID: storeID, BusinessID: businessID, ProductID: l.productID, Change: m, Reason: "refund",
				SaleID: saleID, RefType: "refund", RefID: in.ID, UserID: userID}
			if l.batch != nil {
				mv.BatchID = *l.batch // back to the batch it came from
			}
			if _, err := stock.Apply(ctx, tx, mv); err != nil {
				return 0, err
			}
		}
	}
	// The last refund of a sale gives back its round-off too.
	var refundRound int64
	if roundOff != 0 {
		var all bool
		if err := tx.QueryRow(ctx, `SELECT bool_and(refunded_quantity_milli = quantity_milli) FROM retail_sale_lines WHERE sale_id = $1`, saleID).Scan(&all); err != nil {
			return 0, err
		}
		if all {
			refundRound = roundOff
			amount += roundOff
		}
	}
	credited := min(amount, creditCap)
	if _, err := tx.Exec(ctx, `UPDATE retail_refunds SET amount = $2, tax = $3, taxable = $4, round_off = $5, credited = $6 WHERE id = $1`,
		in.ID, amount, taxSum, taxable, refundRound, credited); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(ctx, `UPDATE retail_sales SET refunded = refunded + $2 WHERE id = $1`, saleID, amount); err != nil {
		return 0, err
	}
	paidBack := amount - credited
	noteNo := fmt.Sprintf("%s-R%06d", code, number)
	if in.Method == "account" && paidBack > 0 {
		if err := s.biz.CreditCustomer(ctx, tx, businessID, *customerID, business.Entry{StoreID: storeID, Amount: paidBack,
			Method: "account", RefModule: "retail", RefID: in.ID, RefNo: noteNo, Note: in.Reason, UserID: userID}); err != nil {
			return 0, err
		}
	}
	if in.Method == "points" && paidBack > paidPoints {
		return 0, apperr.Invalidf("method", fmt.Sprintf("only %d was paid with points: give the rest back another way", paidPoints))
	}
	use := business.VoucherUse{StoreID: storeID, UserID: userID, RefModule: "retail", RefID: in.ID, RefNo: noteNo}
	if in.Method == "voucher" && paidBack > 0 {
		var v business.Voucher
		if in.StoreCredit {
			sc := business.StoreCredit{ValidDays: in.StoreCreditDays, VoucherUse: use}
			if customerID != nil {
				sc.CustomerID = *customerID
			}
			v, err = s.biz.IssueStoreCredit(ctx, tx, businessID, paidBack, sc)
		} else {
			v, err = s.biz.RefundToVoucher(ctx, tx, businessID, saleVoucher, paidBack, use)
		}
		if err != nil {
			return 0, err
		}
		if _, err := tx.Exec(ctx, `UPDATE retail_refunds SET voucher_code = $2 WHERE id = $1`, in.ID, v.Code); err != nil {
			return 0, err
		}
	}
	if customerID != nil {
		pr := business.PointsRefund{OrigRefID: saleID, PointsEntry: business.PointsEntry{StoreID: storeID, UserID: userID,
			RefModule: "retail", RefID: in.ID, RefNo: noteNo, Note: in.Reason}}
		if spend := saleTotal - paidPoints - paidVoucher - paidExchange; spend > 0 && saleTotal > 0 {
			pr.Spend = money.DivRound(amount*spend, saleTotal)
		}
		if in.Method == "points" {
			pr.Redeemed = paidBack
		}
		if err := s.biz.RefundPoints(ctx, tx, businessID, *customerID, pr); err != nil {
			return 0, err
		}
	}
	if err := s.biz.RecordPayment(ctx, tx, business.Payment{StoreID: storeID, UserID: userID, Kind: "refund", Method: in.Method,
		Amount: -paidBack, RefModule: "retail", RefID: in.ID, Note: noteNo}); err != nil {
		return 0, err
	}
	detail := fmt.Sprintf("%s refunds %s-%06d", noteNo, code, saleNo)
	if in.Reason != "" {
		detail += ": " + in.Reason
	}
	if err := s.biz.Audit(ctx, tx, business.AuditEntry{BusinessID: businessID, StoreID: storeID, UserID: userID, ApprovedBy: approver,
		Action: "retail.refund", RefModule: "retail", RefID: in.ID, Amount: amount, Detail: detail}); err != nil {
		return 0, err
	}
	return amount, nil
}

const refundSelect = `SELECT r.id, r.sale_id, r.number, st.code, r.amount, r.tax, r.taxable, r.round_off, r.credited, r.method, r.voucher_code, r.reason,
	r.user_id, r.approved_by, r.created_at,
	COALESCE(json_agg(json_build_object('lineId', rl.line_id, 'quantity', rl.quantity_milli / 1000.0, 'amount', rl.amount,
		'tax', rl.tax, 'taxable', rl.taxable) ORDER BY rl.line_id) FILTER (WHERE rl.line_id IS NOT NULL), '[]')
	FROM retail_refunds r JOIN retail_sales s ON s.id = r.sale_id JOIN stores st ON st.id = s.store_id
	LEFT JOIN retail_refund_lines rl ON rl.refund_id = r.id`

func scanRefund(row pgx.Row) (Refund, error) {
	var r Refund
	var number *int64
	var code string
	err := row.Scan(&r.ID, &r.SaleID, &number, &code, &r.Amount, &r.Tax, &r.Taxable, &r.RoundOff, &r.Credited, &r.Method, &r.VoucherCode, &r.Reason,
		&r.UserID, &r.ApprovedBy, &r.CreatedAt, &r.Lines)
	if number != nil {
		r.Number = *number
		r.CreditNoteNo = fmt.Sprintf("%s-R%06d", code, r.Number)
	}
	return r, err
}

func (s *Service) refund(ctx context.Context, id string) (Refund, error) {
	r, err := scanRefund(s.pool.QueryRow(ctx, refundSelect+` WHERE r.id = $1 GROUP BY r.id, st.code`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return r, apperr.ErrNotFound
	}
	return r, err
}

// ExchangeInput returns items of a sale and sells new ones in one go: the returned items pay for the new sale, and
// the difference is paid (payments in Sale) or given back (by Return.Method).
type ExchangeInput struct {
	SaleID      string      `json:"saleId"`
	Return      RefundInput `json:"return"`
	Sale        Input       `json:"sale"`
	ApprovalPin string      `json:"approvalPin"`
}

type Exchange struct {
	Refund Refund `json:"refund"`
	Sale   Sale   `json:"sale"`
	// > 0: the customer paid this more; < 0: they got this back.
	Net int64 `json:"net"`
}

// Exchange runs a return and a new sale together. Returns need the refund permission (or a manager's PIN).
func (s *Service) Exchange(ctx context.Context, userID, storeID string, in ExchangeInput) (Exchange, error) {
	if in.Return.ApprovalPin == "" {
		in.Return.ApprovalPin = in.ApprovalPin
	}
	if in.Sale.ApprovalPin == "" {
		in.Sale.ApprovalPin = in.ApprovalPin
	}
	if err := s.biz.RequireStore(ctx, userID, perm.CanSell, storeID); err != nil {
		return Exchange{}, err
	}
	approver, err := s.biz.Approve(ctx, userID, storeID, perm.CanRefund, in.Return.ApprovalPin)
	if err != nil {
		return Exchange{}, err
	}
	if !apperr.IsUUID(in.SaleID) {
		return Exchange{}, apperr.Invalidf("saleId", "unknown sale")
	}
	saleID := strings.ToLower(in.SaleID)
	if in.Return.Method == "" {
		in.Return.Method = "cash"
	}
	if err := in.Return.clean(); err != nil {
		return Exchange{}, err
	}
	if err := in.Sale.validate(s.now(), false); err != nil {
		return Exchange{}, err
	}
	if in.Sale.ID == in.Return.ID {
		return Exchange{}, apperr.Invalidf("sale.id", "use different IDs for the return and the sale")
	}
	result := func() (Exchange, error) {
		r, err := s.refund(ctx, in.Return.ID)
		if err != nil {
			return Exchange{}, err
		}
		sale, err := s.get(ctx, in.Sale.ID)
		if err != nil {
			return Exchange{}, err
		}
		return Exchange{Refund: r, Sale: sale, Net: sale.Total - r.Amount}, nil
	}
	if ex, err := result(); err == nil {
		if ex.Refund.SaleID != saleID || ex.Sale.StoreID != storeID {
			return Exchange{}, &apperr.Conflict{Field: "id", Message: "these IDs are already used"}
		}
		return ex, nil // resent
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Price the new sale first: the return is credited up to its total.
		quote, err := s.price(ctx, tx, storeID, &in.Sale)
		if err != nil {
			return err
		}
		amount, err := s.refundTx(ctx, tx, userID, storeID, saleID, approver, &in.Return, quote.total)
		if err != nil {
			return err
		}
		_, err = s.createTx(ctx, tx, userID, storeID, &in.Sale, amount, saleID)
		return err
	})
	if _, ok := apperr.UniqueViolation(err); ok {
		return Exchange{}, &apperr.Conflict{Field: "id", Message: "these IDs are already used"}
	}
	if err != nil {
		return Exchange{}, saleConflict(err)
	}
	if bid, berr := s.biz.StoreBusiness(ctx, storeID); berr == nil {
		s.registerEInvoice(ctx, userID, storeID, bid, in.Return.ID)
	}
	s.afterSale(ctx, userID, storeID, in.Sale.ID)
	return result()
}
