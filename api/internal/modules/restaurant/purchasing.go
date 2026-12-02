package restaurant

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/business"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Buying ingredients from core suppliers: purchase orders (what was ordered) and goods received (what came in).
// Receiving adds stock, sets each ingredient's cost to the latest price paid, and posts the bill to the supplier's
// ledger (biz.PostSupplier). Gated by the core store permission can_purchase.

type SupplierRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type PurchaseLine struct {
	IngredientID string  `json:"ingredientId"`
	Name         string  `json:"name"`
	Unit         string  `json:"unit"`
	Quantity     float64 `json:"quantity"`
	UnitCost     int64   `json:"unitCost"`
	Amount       int64   `json:"amount"`
	Received     float64 `json:"received"` // purchase orders: received so far
}

type PurchaseOrder struct {
	ID         string         `json:"id"`
	Number     int64          `json:"number"`
	PONo       string         `json:"poNo"`
	Supplier   SupplierRef    `json:"supplier"`
	Status     string         `json:"status"` // open | partial | received | cancelled
	ExpectedOn *string        `json:"expectedOn"`
	Note       string         `json:"note"`
	Total      int64          `json:"total"`
	Lines      []PurchaseLine `json:"lines"`
	CreatedAt  time.Time      `json:"createdAt"`
}

type PurchaseLineInput struct {
	IngredientID string  `json:"ingredientId"`
	Quantity     float64 `json:"quantity"`
	UnitCost     int64   `json:"unitCost"`
}

type PurchaseOrderInput struct {
	SupplierID string              `json:"supplierId"`
	ExpectedOn *string             `json:"expectedOn"` // YYYY-MM-DD
	Note       string              `json:"note"`
	Lines      []PurchaseLineInput `json:"lines"`
}

func cleanPurchaseLines(lines []PurchaseLineInput) error {
	if len(lines) == 0 || len(lines) > 200 {
		return apperr.Invalidf("lines", "1–200 ingredients")
	}
	seen := map[string]bool{}
	for i, l := range lines {
		f := fmt.Sprintf("lines[%d]", i)
		if !apperr.IsUUID(l.IngredientID) || seen[strings.ToLower(l.IngredientID)] {
			return apperr.Invalidf(f+".ingredientId", "unknown ingredient, or listed twice")
		}
		seen[strings.ToLower(l.IngredientID)] = true
		if m, ok := qty.ToMilli(l.Quantity); !ok || m <= 0 {
			return apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
		}
		if l.UnitCost < 0 {
			return apperr.Invalidf(f+".unitCost", "0 or more")
		}
	}
	return nil
}

// checkIngredients makes sure every line's ingredient belongs to the business.
func checkIngredients(ctx context.Context, q querier, businessID string, lines []PurchaseLineInput) error {
	ids := make([]string, len(lines))
	for i, l := range lines {
		ids[i] = strings.ToLower(l.IngredientID)
	}
	var n int
	if err := q.QueryRow(ctx, `SELECT count(*) FROM restaurant_ingredients WHERE business_id = $1 AND id = ANY($2::uuid[]) AND NOT archived`,
		businessID, ids).Scan(&n); err != nil {
		return err
	}
	if n != len(ids) {
		return apperr.Invalidf("lines", "unknown ingredient")
	}
	return nil
}

func poNo(code string, n int64) string  { return fmt.Sprintf("%s/PO/%05d", code, n) }
func grnNo(code string, n int64) string { return fmt.Sprintf("%s/GRN/%05d", code, n) }

const poSelect = `SELECT p.id, p.number, st.code, p.supplier_id, su.name, p.status, to_char(p.expected_on, 'YYYY-MM-DD'), p.note, p.total,
	p.created_at FROM restaurant_purchase_orders p JOIN stores st ON st.id = p.store_id JOIN suppliers su ON su.id = p.supplier_id`

func scanPO(row pgx.Row) (PurchaseOrder, error) {
	var p PurchaseOrder
	var code string
	err := row.Scan(&p.ID, &p.Number, &code, &p.Supplier.ID, &p.Supplier.Name, &p.Status, &p.ExpectedOn, &p.Note, &p.Total, &p.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, apperr.ErrNotFound
	}
	p.PONo, p.Lines = poNo(code, p.Number), []PurchaseLine{}
	return p, err
}

func (s *Service) loadPOLines(ctx context.Context, list []PurchaseOrder) error {
	if len(list) == 0 {
		return nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID], ids[i] = i, list[i].ID
	}
	rows, err := s.pool.Query(ctx, `SELECT l.po_id, l.ingredient_id, g.name, g.unit, l.quantity_milli, l.unit_cost, l.received_milli
		FROM restaurant_purchase_order_lines l JOIN restaurant_ingredients g ON g.id = l.ingredient_id
		WHERE l.po_id = ANY($1::uuid[]) ORDER BY l.po_id, l.position`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var poID string
		var l PurchaseLine
		var m, r int64
		if err := rows.Scan(&poID, &l.IngredientID, &l.Name, &l.Unit, &m, &l.UnitCost, &r); err != nil {
			return err
		}
		l.Quantity, l.Received, l.Amount = qty.FromMilli(m), qty.FromMilli(r), qty.Amount(l.UnitCost, m)
		list[idx[poID]].Lines = append(list[idx[poID]].Lines, l)
	}
	return rows.Err()
}

// PurchaseOrders lists an outlet's purchase orders, newest first (status "" = all).
func (s *Service) PurchaseOrders(ctx context.Context, userID, storeID, status string) ([]PurchaseOrder, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, poSelect+` WHERE p.store_id = $1 AND ($2 = '' OR p.status = $2) ORDER BY p.created_at DESC LIMIT 200`,
		storeID, status)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (PurchaseOrder, error) { return scanPO(r) })
	if err != nil {
		return nil, err
	}
	return out, s.loadPOLines(ctx, out)
}

func (s *Service) purchaseOrder(ctx context.Context, storeID, id string) (PurchaseOrder, error) {
	p, err := scanPO(s.pool.QueryRow(ctx, poSelect+` WHERE p.id = $1 AND p.store_id = $2`, id, storeID))
	if err != nil {
		return p, err
	}
	list := []PurchaseOrder{p}
	err = s.loadPOLines(ctx, list)
	return list[0], err
}

func (s *Service) PurchaseOrder(ctx context.Context, userID, storeID, id string) (PurchaseOrder, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return PurchaseOrder{}, err
	}
	if !apperr.IsUUID(id) {
		return PurchaseOrder{}, apperr.ErrNotFound
	}
	return s.purchaseOrder(ctx, storeID, id)
}

// CreatePurchaseOrder orders ingredients from a supplier.
func (s *Service) CreatePurchaseOrder(ctx context.Context, userID, storeID string, in PurchaseOrderInput) (PurchaseOrder, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return PurchaseOrder{}, err
	}
	if err := cleanPurchaseLines(in.Lines); err != nil {
		return PurchaseOrder{}, err
	}
	note, err := cleanNote(in.Note)
	if err != nil {
		return PurchaseOrder{}, err
	}
	if in.ExpectedOn != nil && *in.ExpectedOn == "" {
		in.ExpectedOn = nil
	}
	if in.ExpectedOn != nil {
		if _, err := time.Parse("2006-01-02", *in.ExpectedOn); err != nil {
			return PurchaseOrder{}, apperr.Invalidf("expectedOn", "YYYY-MM-DD")
		}
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return PurchaseOrder{}, err
	}
	if _, err := s.biz.SupplierForPurchase(ctx, s.pool, bid, in.SupplierID); err != nil {
		return PurchaseOrder{}, err
	}
	if err := checkIngredients(ctx, s.pool, bid, in.Lines); err != nil {
		return PurchaseOrder{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		n, err := nextNumber(ctx, tx, storeID, "next_po_no")
		if err != nil {
			return err
		}
		var total int64
		for _, l := range in.Lines {
			m, _ := qty.ToMilli(l.Quantity)
			total += qty.Amount(l.UnitCost, m)
		}
		if err := tx.QueryRow(ctx, `INSERT INTO restaurant_purchase_orders (store_id, business_id, number, supplier_id, expected_on, note,
			total, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`, storeID, bid, n, in.SupplierID, in.ExpectedOn,
			note, total, userID).Scan(&id); err != nil {
			return err
		}
		for i, l := range in.Lines {
			m, _ := qty.ToMilli(l.Quantity)
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_purchase_order_lines (po_id, ingredient_id, quantity_milli, unit_cost, position)
				VALUES ($1, $2, $3, $4, $5)`, id, strings.ToLower(l.IngredientID), m, l.UnitCost, i); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return PurchaseOrder{}, err
	}
	return s.purchaseOrder(ctx, storeID, id)
}

// CancelPurchaseOrder cancels an order nothing was received against yet.
func (s *Service) CancelPurchaseOrder(ctx context.Context, userID, storeID, id string) (PurchaseOrder, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return PurchaseOrder{}, err
	}
	if !apperr.IsUUID(id) {
		return PurchaseOrder{}, apperr.ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `UPDATE restaurant_purchase_orders SET status = 'cancelled', updated_at = now()
		WHERE id = $1 AND store_id = $2 AND status = 'open'`, id, storeID)
	if err != nil {
		return PurchaseOrder{}, err
	}
	if tag.RowsAffected() == 0 {
		if _, err := s.purchaseOrder(ctx, storeID, id); err != nil {
			return PurchaseOrder{}, err
		}
		return PurchaseOrder{}, apperr.Invalidf("status", "only open orders with nothing received cancel")
	}
	return s.purchaseOrder(ctx, storeID, id)
}

type GoodsReceipt struct {
	ID              string         `json:"id"`
	Number          int64          `json:"number"`
	GRNNo           string         `json:"grnNo"`
	Supplier        SupplierRef    `json:"supplier"`
	PurchaseOrderID *string        `json:"purchaseOrderId"`
	SupplierBillNo  string         `json:"supplierBillNo"`
	Subtotal        int64          `json:"subtotal"`
	Tax             int64          `json:"tax"`
	Total           int64          `json:"total"`
	Note            string         `json:"note"`
	Lines           []PurchaseLine `json:"lines"`
	CreatedAt       time.Time      `json:"createdAt"`
}

type GoodsReceiptInput struct {
	SupplierID      string              `json:"supplierId"`
	PurchaseOrderID string              `json:"purchaseOrderId"`
	SupplierBillNo  string              `json:"supplierBillNo"`
	Tax             int64               `json:"tax"` // on the supplier's bill
	Note            string              `json:"note"`
	Lines           []PurchaseLineInput `json:"lines"`
}

const grnSelect = `SELECT r.id, r.number, st.code, r.supplier_id, su.name, r.po_id, r.supplier_bill_no, r.subtotal, r.tax, r.total,
	r.note, r.created_at FROM restaurant_goods_receipts r JOIN stores st ON st.id = r.store_id JOIN suppliers su ON su.id = r.supplier_id`

func scanGRN(row pgx.Row) (GoodsReceipt, error) {
	var g GoodsReceipt
	var code string
	err := row.Scan(&g.ID, &g.Number, &code, &g.Supplier.ID, &g.Supplier.Name, &g.PurchaseOrderID, &g.SupplierBillNo, &g.Subtotal,
		&g.Tax, &g.Total, &g.Note, &g.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return g, apperr.ErrNotFound
	}
	g.GRNNo, g.Lines = grnNo(code, g.Number), []PurchaseLine{}
	return g, err
}

func (s *Service) loadGRNLines(ctx context.Context, list []GoodsReceipt) error {
	if len(list) == 0 {
		return nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i := range list {
		idx[list[i].ID], ids[i] = i, list[i].ID
	}
	rows, err := s.pool.Query(ctx, `SELECT l.receipt_id, l.ingredient_id, g.name, g.unit, l.quantity_milli, l.unit_cost, l.amount
		FROM restaurant_goods_receipt_lines l JOIN restaurant_ingredients g ON g.id = l.ingredient_id
		WHERE l.receipt_id = ANY($1::uuid[]) ORDER BY l.receipt_id, l.position`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var rid string
		var l PurchaseLine
		var m int64
		if err := rows.Scan(&rid, &l.IngredientID, &l.Name, &l.Unit, &m, &l.UnitCost, &l.Amount); err != nil {
			return err
		}
		l.Quantity, l.Received = qty.FromMilli(m), qty.FromMilli(m)
		list[idx[rid]].Lines = append(list[idx[rid]].Lines, l)
	}
	return rows.Err()
}

func (s *Service) GoodsReceipts(ctx context.Context, userID, storeID string) ([]GoodsReceipt, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, grnSelect+` WHERE r.store_id = $1 ORDER BY r.created_at DESC LIMIT 200`, storeID)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (GoodsReceipt, error) { return scanGRN(r) })
	if err != nil {
		return nil, err
	}
	return out, s.loadGRNLines(ctx, out)
}

func (s *Service) goodsReceipt(ctx context.Context, storeID, id string) (GoodsReceipt, error) {
	g, err := scanGRN(s.pool.QueryRow(ctx, grnSelect+` WHERE r.id = $1 AND r.store_id = $2`, id, storeID))
	if err != nil {
		return g, err
	}
	list := []GoodsReceipt{g}
	err = s.loadGRNLines(ctx, list)
	return list[0], err
}

func (s *Service) GoodsReceipt(ctx context.Context, userID, storeID, id string) (GoodsReceipt, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return GoodsReceipt{}, err
	}
	if !apperr.IsUUID(id) {
		return GoodsReceipt{}, apperr.ErrNotFound
	}
	return s.goodsReceipt(ctx, storeID, id)
}

// ReceiveGoods records ingredients received from a supplier (against a purchase order or not): stock goes up,
// ingredient costs become the price paid, the purchase order's received quantities move, and the bill is posted to
// the supplier's ledger.
func (s *Service) ReceiveGoods(ctx context.Context, userID, storeID string, in GoodsReceiptInput) (GoodsReceipt, error) {
	if err := s.biz.RequireStore(ctx, userID, authz.CanPurchase, storeID); err != nil {
		return GoodsReceipt{}, err
	}
	if err := cleanPurchaseLines(in.Lines); err != nil {
		return GoodsReceipt{}, err
	}
	if in.Tax < 0 {
		return GoodsReceipt{}, apperr.Invalidf("tax", "0 or more")
	}
	note, err := cleanNote(in.Note)
	if err != nil {
		return GoodsReceipt{}, err
	}
	bill, err := cleanText("supplierBillNo", in.SupplierBillNo, 60)
	if err != nil {
		return GoodsReceipt{}, err
	}
	if in.PurchaseOrderID != "" && !apperr.IsUUID(in.PurchaseOrderID) {
		return GoodsReceipt{}, apperr.Invalidf("purchaseOrderId", "unknown purchase order")
	}
	bid, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return GoodsReceipt{}, err
	}
	if _, err := s.biz.SupplierForPurchase(ctx, s.pool, bid, in.SupplierID); err != nil {
		return GoodsReceipt{}, err
	}
	if err := checkIngredients(ctx, s.pool, bid, in.Lines); err != nil {
		return GoodsReceipt{}, err
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var poID *string
		if in.PurchaseOrderID != "" {
			var supplier, status string
			err := tx.QueryRow(ctx, `SELECT supplier_id, status FROM restaurant_purchase_orders WHERE id = $1 AND store_id = $2 FOR UPDATE`,
				in.PurchaseOrderID, storeID).Scan(&supplier, &status)
			if errors.Is(err, pgx.ErrNoRows) {
				return apperr.Invalidf("purchaseOrderId", "unknown purchase order")
			}
			if err != nil {
				return err
			}
			if !strings.EqualFold(supplier, in.SupplierID) {
				return apperr.Invalidf("supplierId", "the purchase order is with another supplier")
			}
			if status == "cancelled" || status == "received" {
				return apperr.Invalidf("purchaseOrderId", "this purchase order is "+status)
			}
			v := strings.ToLower(in.PurchaseOrderID)
			poID = &v
		}
		n, err := nextNumber(ctx, tx, storeID, "next_grn_no")
		if err != nil {
			return err
		}
		var subtotal int64
		for _, l := range in.Lines {
			m, _ := qty.ToMilli(l.Quantity)
			subtotal += qty.Amount(l.UnitCost, m)
		}
		if err := tx.QueryRow(ctx, `INSERT INTO restaurant_goods_receipts (store_id, business_id, number, supplier_id, po_id, supplier_bill_no,
			subtotal, tax, total, note, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
			storeID, bid, n, in.SupplierID, poID, bill, subtotal, in.Tax, subtotal+in.Tax, note, userID).Scan(&id); err != nil {
			return err
		}
		var code string
		if err := tx.QueryRow(ctx, `SELECT code FROM stores WHERE id = $1`, storeID).Scan(&code); err != nil {
			return err
		}
		ref := grnNo(code, n)
		for i, l := range in.Lines {
			gid := strings.ToLower(l.IngredientID)
			m, _ := qty.ToMilli(l.Quantity)
			if _, err := tx.Exec(ctx, `INSERT INTO restaurant_goods_receipt_lines (receipt_id, ingredient_id, quantity_milli, unit_cost, amount, position)
				VALUES ($1, $2, $3, $4, $5, $6)`, id, gid, m, l.UnitCost, qty.Amount(l.UnitCost, m), i); err != nil {
				return err
			}
			if err := moveStock(ctx, tx, storeID, bid, gid, m, "purchase", ref, userID); err != nil {
				return err
			}
			if l.UnitCost > 0 {
				if _, err := tx.Exec(ctx, `UPDATE restaurant_ingredients SET cost = $2, updated_at = now() WHERE id = $1`, gid, l.UnitCost); err != nil {
					return err
				}
			}
			if poID != nil {
				if _, err := tx.Exec(ctx, `UPDATE restaurant_purchase_order_lines SET received_milli = received_milli + $3
					WHERE po_id = $1 AND ingredient_id = $2`, *poID, gid, m); err != nil {
					return err
				}
			}
		}
		if poID != nil {
			if _, err := tx.Exec(ctx, `UPDATE restaurant_purchase_orders SET updated_at = now(),
				status = CASE WHEN NOT EXISTS (SELECT 1 FROM restaurant_purchase_order_lines WHERE po_id = $1 AND received_milli < quantity_milli)
					THEN 'received' ELSE 'partial' END WHERE id = $1`, *poID); err != nil {
				return err
			}
		}
		if bill == "" {
			bill = ref
		}
		_, err = s.biz.PostSupplier(ctx, tx, bid, in.SupplierID, business.SupplierEntry{StoreID: storeID, Kind: "bill", Amount: subtotal + in.Tax,
			RefModule: ID, RefID: id, RefNo: bill, Note: "Goods received " + ref, UserID: userID})
		return err
	})
	if err != nil {
		return GoodsReceipt{}, err
	}
	s.stockChanged(ctx, storeID)
	return s.goodsReceipt(ctx, storeID, id)
}

// moveStock changes an ingredient's stock at an outlet and records the movement.
func moveStock(ctx context.Context, tx pgx.Tx, storeID, businessID, ingredientID string, change int64, reason, note, userID string) error {
	if change == 0 {
		return nil
	}
	if _, err := tx.Exec(ctx, `INSERT INTO restaurant_ingredient_stock (store_id, ingredient_id, business_id, quantity_milli)
		VALUES ($1, $2, $3, $4) ON CONFLICT (store_id, ingredient_id) DO UPDATE
		SET quantity_milli = restaurant_ingredient_stock.quantity_milli + EXCLUDED.quantity_milli, updated_at = now()`,
		storeID, ingredientID, businessID, change); err != nil {
		return err
	}
	var user *string
	if userID != "" {
		user = &userID
	}
	_, err := tx.Exec(ctx, `INSERT INTO restaurant_stock_movements (store_id, ingredient_id, change_milli, reason, note, user_id)
		VALUES ($1, $2, $3, $4, $5, $6)`, storeID, ingredientID, change, reason, note, user)
	return err
}
