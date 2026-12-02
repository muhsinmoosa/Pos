package business

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/authz"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Suppliers belong to the business and are shared by every module. Modules post purchase bills and returns with
// PostSupplier; the business pays them with PaySupplier. balance > 0 is what the business owes.

type Supplier struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Phone     string    `json:"phone"`
	Email     string    `json:"email"`
	TaxID     string    `json:"taxId"`
	Region    string    `json:"region"`
	Address   string    `json:"address"`
	Notes     string    `json:"notes"`
	Balance   int64     `json:"balance"`
	Archived  bool      `json:"archived"`
	CreatedAt time.Time `json:"createdAt"`
}

const supplierCols = `id, name, phone, email, tax_id, region, address, notes, balance, archived, created_at`

func scanSupplier(row pgx.Row) (Supplier, error) {
	var su Supplier
	err := row.Scan(&su.ID, &su.Name, &su.Phone, &su.Email, &su.TaxID, &su.Region, &su.Address, &su.Notes, &su.Balance,
		&su.Archived, &su.CreatedAt)
	return su, err
}

type SupplierInput struct {
	Name     string `json:"name"`
	Phone    string `json:"phone"`
	Email    string `json:"email"`
	TaxID    string `json:"taxId"`
	Region   string `json:"region"`
	Address  string `json:"address"`
	Notes    string `json:"notes"`
	Archived bool   `json:"archived"`
}

func (in *SupplierInput) clean() error {
	c := CustomerInput{Name: in.Name, Phone: in.Phone, Email: in.Email, TaxID: in.TaxID, Region: in.Region, Address: in.Address, Notes: in.Notes}
	if err := c.clean(); err != nil {
		return err
	}
	in.Name, in.Phone, in.Email, in.TaxID, in.Region, in.Address, in.Notes = c.Name, c.Phone, c.Email, c.TaxID, c.Region, c.Address, c.Notes
	return nil
}

// supplierAccess: owners/admins, and anyone who may purchase at one of the business's stores.
func (s *Service) supplierAccess(ctx context.Context, userID, businessID string) error {
	if err := s.canSee(ctx, userID, businessID); err != nil {
		return err
	}
	ok, err := s.authz.Check(ctx, authz.User(userID), string(authz.CanManageSuppliers), authz.Business(businessID))
	if err != nil || ok {
		return err
	}
	rows, err := s.pool.Query(ctx, `SELECT id FROM stores WHERE business_id = $1`, businessID)
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	for _, id := range ids {
		if ok, err := s.authz.Check(ctx, authz.User(userID), string(authz.CanPurchase), authz.Store(id)); err != nil || ok {
			return err
		}
	}
	return apperr.ErrForbidden
}

func (s *Service) Suppliers(ctx context.Context, userID, businessID, q string, limit, offset int) ([]Supplier, int, error) {
	if err := s.supplierAccess(ctx, userID, businessID); err != nil {
		return nil, 0, err
	}
	q = strings.ToLower(strings.TrimSpace(q))
	where := ` WHERE business_id = $1 AND NOT archived AND ($2 = '' OR lower(name) LIKE '%' || $2 || '%' OR phone LIKE '%' || $2 || '%'
		OR lower(tax_id) LIKE '%' || $2 || '%')`
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM suppliers`+where, businessID, q).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+supplierCols+` FROM suppliers`+where+` ORDER BY lower(name) LIMIT $3 OFFSET $4`, businessID, q, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []Supplier{}
	for rows.Next() {
		su, err := scanSupplier(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, su)
	}
	return out, total, rows.Err()
}

func (s *Service) supplier(ctx context.Context, q module.Querier, businessID, id string) (Supplier, error) {
	if !apperr.IsUUID(id) {
		return Supplier{}, apperr.ErrNotFound
	}
	su, err := scanSupplier(q.QueryRow(ctx, `SELECT `+supplierCols+` FROM suppliers WHERE id = $1 AND business_id = $2`, id, businessID))
	if errors.Is(err, pgx.ErrNoRows) {
		return su, apperr.ErrNotFound
	}
	return su, err
}

func (s *Service) GetSupplier(ctx context.Context, userID, businessID, id string) (Supplier, error) {
	if err := s.supplierAccess(ctx, userID, businessID); err != nil {
		return Supplier{}, err
	}
	return s.supplier(ctx, s.pool, businessID, id)
}

// SupplierForPurchase checks a supplier belongs to the business (for a module's purchase).
func (s *Service) SupplierForPurchase(ctx context.Context, q module.Querier, businessID, id string) (Supplier, error) {
	su, err := s.supplier(ctx, q, businessID, id)
	if errors.Is(err, apperr.ErrNotFound) {
		return su, apperr.Invalidf("supplierId", "unknown supplier")
	}
	return su, err
}

func (s *Service) CreateSupplier(ctx context.Context, userID, businessID string, in SupplierInput) (Supplier, error) {
	if err := s.supplierAccess(ctx, userID, businessID); err != nil {
		return Supplier{}, err
	}
	if err := in.clean(); err != nil {
		return Supplier{}, err
	}
	return scanSupplier(s.pool.QueryRow(ctx, `INSERT INTO suppliers (business_id, name, phone, email, tax_id, region, address, notes)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING `+supplierCols,
		businessID, in.Name, in.Phone, in.Email, in.TaxID, in.Region, in.Address, in.Notes))
}

func (s *Service) UpdateSupplier(ctx context.Context, userID, businessID, id string, in SupplierInput) (Supplier, error) {
	if err := s.RequireBusiness(ctx, userID, authz.CanManageSuppliers, businessID); err != nil {
		return Supplier{}, err
	}
	if !apperr.IsUUID(id) {
		return Supplier{}, apperr.ErrNotFound
	}
	if err := in.clean(); err != nil {
		return Supplier{}, err
	}
	su, err := scanSupplier(s.pool.QueryRow(ctx, `UPDATE suppliers SET name = $3, phone = $4, email = $5, tax_id = $6, region = $7,
		address = $8, notes = $9, archived = $10, updated_at = now() WHERE id = $1 AND business_id = $2 RETURNING `+supplierCols,
		id, businessID, in.Name, in.Phone, in.Email, in.TaxID, in.Region, in.Address, in.Notes, in.Archived))
	if errors.Is(err, pgx.ErrNoRows) {
		return su, apperr.ErrNotFound
	}
	return su, err
}

// SupplierEntry is a change to what we owe a supplier.
type SupplierEntry struct {
	StoreID   string
	Kind      string // bill, payment, return, adjustment
	Amount    int64  // > 0: we owe more
	Method    string
	RefModule string
	RefID     string
	RefNo     string // their bill number
	Note      string
	UserID    string
}

// PostSupplier records a bill (Amount > 0) or a return/payment (< 0) inside the caller's transaction.
func (s *Service) PostSupplier(ctx context.Context, tx pgx.Tx, businessID, supplierID string, e SupplierEntry) (Supplier, error) {
	if e.Amount == 0 {
		return Supplier{}, nil
	}
	var balance int64
	err := tx.QueryRow(ctx, `SELECT balance FROM suppliers WHERE id = $1 AND business_id = $2 FOR UPDATE`, supplierID, businessID).Scan(&balance)
	if errors.Is(err, pgx.ErrNoRows) {
		return Supplier{}, apperr.Invalidf("supplierId", "unknown supplier")
	}
	if err != nil {
		return Supplier{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO supplier_ledger (supplier_id, store_id, kind, amount, balance, method, ref_module, ref_id, ref_no, note, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, supplierID, nullable(e.StoreID), e.Kind, e.Amount, balance+e.Amount,
		e.Method, e.RefModule, e.RefID, e.RefNo, e.Note, nullable(e.UserID)); err != nil {
		return Supplier{}, err
	}
	return scanSupplier(tx.QueryRow(ctx, `UPDATE suppliers SET balance = balance + $2, updated_at = now() WHERE id = $1 RETURNING `+supplierCols,
		supplierID, e.Amount))
}

func (s *Service) SupplierLedger(ctx context.Context, userID, businessID, id string, limit, offset int) ([]LedgerEntry, error) {
	if _, err := s.GetSupplier(ctx, userID, businessID, id); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, store_id, kind, amount, balance, method, ref_module, ref_id, ref_no, note, created_by, created_at
		FROM supplier_ledger WHERE supplier_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`, id, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []LedgerEntry{}
	for rows.Next() {
		var e LedgerEntry
		if err := rows.Scan(&e.ID, &e.StoreID, &e.Kind, &e.Amount, &e.Balance, &e.Method, &e.RefModule, &e.RefID, &e.RefNo,
			&e.Note, &e.CreatedBy, &e.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

type SupplierPaymentInput struct {
	StoreID string `json:"storeId"` // "" = paid by the business (bank); a store: cash from its till goes out of the caller's shift
	Amount  int64  `json:"amount"`
	Method  string `json:"method"`
	RefNo   string `json:"refNo"`
	Note    string `json:"note"`
}

// PaySupplier records paying a supplier. From a store it needs can_purchase there and cash leaves the caller's
// shift; without a store it needs can_manage_suppliers. Audited.
func (s *Service) PaySupplier(ctx context.Context, userID, businessID, id string, in SupplierPaymentInput) (Supplier, error) {
	if in.StoreID != "" {
		if err := s.RequireStore(ctx, userID, authz.CanPurchase, in.StoreID); err != nil {
			return Supplier{}, err
		}
		if bid, err := s.StoreBusiness(ctx, in.StoreID); err != nil || bid != businessID {
			return Supplier{}, apperr.ErrNotFound
		}
	} else if err := s.RequireBusiness(ctx, userID, authz.CanManageSuppliers, businessID); err != nil {
		return Supplier{}, err
	}
	if in.Amount <= 0 {
		return Supplier{}, apperr.Invalidf("amount", "must be more than zero")
	}
	if !payMethods[in.Method] {
		return Supplier{}, apperr.Invalidf("method", "cash, card, upi, bank, cheque or other")
	}
	if _, err := s.supplier(ctx, s.pool, businessID, id); err != nil {
		return Supplier{}, err
	}
	var su Supplier
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		su, err = s.PostSupplier(ctx, tx, businessID, id, SupplierEntry{StoreID: in.StoreID, Kind: "payment", Amount: -in.Amount,
			Method: in.Method, RefNo: strings.TrimSpace(in.RefNo), Note: strings.TrimSpace(in.Note), UserID: userID})
		if err != nil {
			return err
		}
		if in.StoreID != "" && in.Method == "cash" {
			if err := s.recordPayOut(ctx, tx, in.StoreID, userID, in.Amount, "Paid "+su.Name); err != nil {
				return err
			}
		}
		return s.Audit(ctx, tx, AuditEntry{BusinessID: businessID, StoreID: in.StoreID, UserID: userID, Action: "supplier.payment",
			RefModule: "core", RefID: id, Amount: in.Amount, Detail: in.Method + " " + in.RefNo})
	})
	return su, err
}

// recordPayOut takes cash out of the user's open shift, if they have one.
func (s *Service) recordPayOut(ctx context.Context, tx pgx.Tx, storeID, userID string, amount int64, note string) error {
	var shiftID string
	err := tx.QueryRow(ctx, `SELECT id FROM shifts WHERE store_id = $1 AND opened_by = $2 AND closed_at IS NULL`, storeID, userID).Scan(&shiftID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO shift_payments (shift_id, kind, method, amount, note, created_by) VALUES ($1, 'pay_out', 'cash', $2, $3, $4)`,
		shiftID, -amount, note, userID)
	return err
}
