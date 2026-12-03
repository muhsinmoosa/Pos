package inventory

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/perm"
	"github.com/muhsinmoosa/pos/api/internal/modules/retail/stock"
	"github.com/muhsinmoosa/pos/api/internal/qty"
)

// Transfers between two stores of a business: the sending store's manager sends (stock leaves, in transit), the
// receiving store's manager receives what arrived (stock comes in; the rest is the discrepancy). Batches travel
// with the stock: what arrives goes into batches with the same number and expiry.

type TransferLine struct {
	ProductID   string   `json:"productId"`
	Name        string   `json:"name"`
	Unit        string   `json:"unit"`
	Sent        float64  `json:"sent"`
	Received    *float64 `json:"received"`
	Discrepancy float64  `json:"discrepancy"` // sent − received, once received
	UnitCost    int64    `json:"unitCost"`
}

type Transfer struct {
	ID          string         `json:"id"`
	Number      int64          `json:"number"`
	TransferNo  string         `json:"transferNo"`
	FromStoreID string         `json:"fromStoreId"`
	FromStore   string         `json:"fromStore"`
	ToStoreID   string         `json:"toStoreId"`
	ToStore     string         `json:"toStore"`
	Status      string         `json:"status"` // in_transit | received | cancelled
	Note        string         `json:"note"`
	SentBy      string         `json:"sentBy"`
	SentAt      time.Time      `json:"sentAt"`
	ReceivedBy  *string        `json:"receivedBy"`
	ReceivedAt  *time.Time     `json:"receivedAt"`
	LineCount   int            `json:"lineCount"`
	Short       bool           `json:"short"` // received with a discrepancy
	Lines       []TransferLine `json:"lines"` // empty in lists
}

type TransferInput struct {
	ToStoreID string `json:"toStoreId"`
	Note      string `json:"note"`
	Lines     []struct {
		ProductID string  `json:"productId"`
		Quantity  float64 `json:"quantity"`
	} `json:"lines"`
}

type batchOut struct {
	BatchNo   string     `json:"batchNo"`
	ExpiresOn *time.Time `json:"expiresOn"`
	Milli     int64      `json:"milli"`
	Cost      int64      `json:"cost"`
}

// SendTransfer takes stock out of a store toward another store of the business.
func (s *Service) SendTransfer(ctx context.Context, userID, storeID string, in TransferInput) (Transfer, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanManageInventory, storeID); err != nil {
		return Transfer{}, err
	}
	businessID, err := s.biz.StoreBusiness(ctx, storeID)
	if err != nil {
		return Transfer{}, err
	}
	if !apperr.IsUUID(in.ToStoreID) || strings.EqualFold(in.ToStoreID, storeID) {
		return Transfer{}, apperr.Invalidf("toStoreId", "another store of this business")
	}
	if to, err := s.biz.StoreBusiness(ctx, in.ToStoreID); err != nil || to != businessID {
		return Transfer{}, apperr.Invalidf("toStoreId", "another store of this business")
	}
	in.Note = strings.TrimSpace(in.Note)
	if utf8.RuneCountInString(in.Note) > 300 {
		return Transfer{}, apperr.Invalidf("note", "too long")
	}
	if len(in.Lines) == 0 || len(in.Lines) > 500 {
		return Transfer{}, apperr.Invalidf("lines", "1–500 products")
	}
	var id string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		n, err := stock.Next(ctx, tx, storeID, "transfer")
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO retail_transfers (business_id, from_store_id, to_store_id, number, note, sent_by)
			VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, businessID, storeID, in.ToStoreID, n, in.Note, userID).Scan(&id); err != nil {
			return err
		}
		seen := map[string]bool{}
		for i, l := range in.Lines {
			f := fmt.Sprintf("lines[%d]", i)
			pid := strings.ToLower(l.ProductID)
			if !apperr.IsUUID(pid) || seen[pid] {
				return apperr.Invalidf(f+".productId", "unknown product (or listed twice)")
			}
			seen[pid] = true
			m, ok := qty.ToMilli(l.Quantity)
			if !ok || m <= 0 {
				return apperr.Invalidf(f+".quantity", "more than 0, up to 3 decimals")
			}
			var cost int64
			if err := tx.QueryRow(ctx, `SELECT cost FROM retail_products WHERE id = $1 AND business_id = $2 AND NOT archived`, pid, businessID).
				Scan(&cost); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return apperr.Invalidf(f+".productId", "unknown product")
				}
				return err
			}
			allocs, err := stock.Apply(ctx, tx, stock.Move{StoreID: storeID, BusinessID: businessID, ProductID: pid, Change: -m,
				Reason: "transfer_out", RefType: "transfer", RefID: id, UserID: userID, ExpiredPolicy: "warn"})
			if err != nil {
				return err
			}
			batches := []batchOut{}
			for _, a := range allocs {
				batches = append(batches, batchOut{BatchNo: a.BatchNo, ExpiresOn: a.ExpiresOn, Milli: -a.Milli, Cost: a.Cost})
			}
			if _, err := tx.Exec(ctx, `INSERT INTO retail_transfer_lines (transfer_id, product_id, sent_milli, unit_cost, batches)
				VALUES ($1, $2, $3, $4, $5)`, id, pid, m, cost, batches); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Transfer{}, err
	}
	return s.transfer(ctx, storeID, id)
}

const transferSelect = `SELECT t.id, t.number, fs.code, t.from_store_id, fs.name, t.to_store_id, ts.name, t.status, t.note, t.sent_by, t.sent_at,
	t.received_by, t.received_at, (SELECT count(*) FROM retail_transfer_lines l WHERE l.transfer_id = t.id),
	EXISTS (SELECT 1 FROM retail_transfer_lines l WHERE l.transfer_id = t.id AND l.received_milli IS DISTINCT FROM l.sent_milli AND t.status = 'received') FROM retail_transfers t JOIN stores fs ON fs.id = t.from_store_id JOIN stores ts ON ts.id = t.to_store_id`

func scanTransfer(row pgx.Row) (Transfer, error) {
	var t Transfer
	var code string
	err := row.Scan(&t.ID, &t.Number, &code, &t.FromStoreID, &t.FromStore, &t.ToStoreID, &t.ToStore, &t.Status, &t.Note, &t.SentBy,
		&t.SentAt, &t.ReceivedBy, &t.ReceivedAt, &t.LineCount, &t.Short)
	t.TransferNo = fmt.Sprintf("%s-T%06d", code, t.Number)
	return t, err
}

// transfer loads a transfer that leaves or reaches storeID.
func (s *Service) transfer(ctx context.Context, storeID, id string) (Transfer, error) {
	if !apperr.IsUUID(id) {
		return Transfer{}, apperr.ErrNotFound
	}
	t, err := scanTransfer(s.pool.QueryRow(ctx, transferSelect+` WHERE t.id = $1 AND (t.from_store_id = $2 OR t.to_store_id = $2)`, id, storeID))
	if errors.Is(err, pgx.ErrNoRows) {
		return t, apperr.ErrNotFound
	}
	if err != nil {
		return t, err
	}
	rows, err := s.pool.Query(ctx, `SELECT l.product_id, p.name, p.unit, l.sent_milli, l.received_milli, l.unit_cost
		FROM retail_transfer_lines l JOIN retail_products p ON p.id = l.product_id WHERE l.transfer_id = $1 ORDER BY lower(p.name)`, id)
	if err != nil {
		return t, err
	}
	defer rows.Close()
	t.Lines = []TransferLine{}
	for rows.Next() {
		var l TransferLine
		var sent int64
		var recv *int64
		if err := rows.Scan(&l.ProductID, &l.Name, &l.Unit, &sent, &recv, &l.UnitCost); err != nil {
			return t, err
		}
		l.Sent = qty.FromMilli(sent)
		if recv != nil {
			r := qty.FromMilli(*recv)
			l.Received, l.Discrepancy = &r, qty.FromMilli(sent-*recv)
		}
		t.Lines = append(t.Lines, l)
	}
	return t, rows.Err()
}

func (s *Service) GetTransfer(ctx context.Context, userID, storeID, id string) (Transfer, error) {
	if err := s.requireRead(ctx, userID, storeID); err != nil {
		return Transfer{}, err
	}
	return s.transfer(ctx, storeID, id)
}

// Transfers lists a store's transfers both ways (direction "in" or "out" to narrow it).
func (s *Service) Transfers(ctx context.Context, userID, storeID, direction string) ([]Transfer, error) {
	if err := s.requireRead(ctx, userID, storeID); err != nil {
		return nil, err
	}
	where := ` WHERE (t.from_store_id = $1 OR t.to_store_id = $1)`
	switch direction {
	case "in":
		where = ` WHERE t.to_store_id = $1`
	case "out":
		where = ` WHERE t.from_store_id = $1`
	}
	rows, err := s.pool.Query(ctx, transferSelect+where+` ORDER BY t.sent_at DESC LIMIT 100`, storeID)
	if err != nil {
		return nil, err
	}
	out := []Transfer{}
	for rows.Next() {
		t, err := scanTransfer(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		t.Lines = []TransferLine{}
		out = append(out, t)
	}
	rows.Close()
	return out, rows.Err()
}

type ReceiveInput struct {
	// What arrived of each product; products left out arrived in full.
	Lines []struct {
		ProductID string  `json:"productId"`
		Quantity  float64 `json:"quantity"`
	} `json:"lines"`
}

// ReceiveTransfer brings a transfer's stock into the receiving store (storeID).
func (s *Service) ReceiveTransfer(ctx context.Context, userID, storeID, id string, in ReceiveInput) (Transfer, error) {
	return s.finishTransfer(ctx, userID, storeID, id, &in)
}

// CancelTransfer puts the stock back into the sending store (storeID) while it is still in transit.
func (s *Service) CancelTransfer(ctx context.Context, userID, storeID, id string) (Transfer, error) {
	return s.finishTransfer(ctx, userID, storeID, id, nil)
}

func (s *Service) finishTransfer(ctx context.Context, userID, storeID, id string, in *ReceiveInput) (Transfer, error) {
	if err := s.biz.RequireStore(ctx, userID, perm.CanManageInventory, storeID); err != nil {
		return Transfer{}, err
	}
	if !apperr.IsUUID(id) {
		return Transfer{}, apperr.ErrNotFound
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var from, to, status, businessID string
		err := tx.QueryRow(ctx, `SELECT from_store_id, to_store_id, status, business_id FROM retail_transfers WHERE id = $1 FOR UPDATE`, id).
			Scan(&from, &to, &status, &businessID)
		if errors.Is(err, pgx.ErrNoRows) {
			return apperr.ErrNotFound
		}
		if err != nil {
			return err
		}
		target := to
		if in == nil {
			target = from
		}
		if storeID != target {
			if storeID == from || storeID == to {
				if in == nil {
					return &apperr.Conflict{Field: "status", Message: "only the sending store cancels a transfer"}
				}
				return &apperr.Conflict{Field: "status", Message: "only the receiving store receives a transfer"}
			}
			return apperr.ErrNotFound
		}
		if status != "in_transit" {
			return &apperr.Conflict{Field: "status", Message: "this transfer is " + strings.ReplaceAll(status, "_", " ")}
		}
		arrived := map[string]int64{}
		if in != nil {
			for i, l := range in.Lines {
				m, ok := qty.ToMilli(l.Quantity)
				if !ok || m < 0 {
					return apperr.Invalidf(fmt.Sprintf("lines[%d].quantity", i), "0 or more, up to 3 decimals")
				}
				arrived[strings.ToLower(l.ProductID)] = m
			}
		}
		type line struct {
			product string
			sent    int64
			cost    int64
			batches []batchOut
		}
		var lines []line
		rows, err := tx.Query(ctx, `SELECT product_id, sent_milli, unit_cost, batches FROM retail_transfer_lines WHERE transfer_id = $1`, id)
		if err != nil {
			return err
		}
		for rows.Next() {
			var l line
			if err := rows.Scan(&l.product, &l.sent, &l.cost, &l.batches); err != nil {
				rows.Close()
				return err
			}
			lines = append(lines, l)
		}
		rows.Close()
		for p := range arrived {
			found := false
			for _, l := range lines {
				found = found || l.product == p
			}
			if !found {
				return apperr.Invalidf("lines", "a product that wasn't sent")
			}
		}
		reason := "transfer_in"
		if in == nil {
			reason = "transfer_out" // back where it came from
		}
		for _, l := range lines {
			got := l.sent
			if m, ok := arrived[l.product]; ok {
				got = m
			}
			if got > l.sent {
				return apperr.Invalidf("lines", "more arrived than was sent: record the extra as a stock adjustment")
			}
			// Batches first, in the order they left; anything not batched comes in plain.
			left := got
			for _, b := range l.batches {
				if left == 0 {
					break
				}
				n := min(left, b.Milli)
				left -= n
				if _, err := stock.Apply(ctx, tx, stock.Move{StoreID: target, BusinessID: businessID, ProductID: l.product, Change: n,
					Reason: reason, RefType: "transfer", RefID: id, UserID: userID, BatchNo: b.BatchNo, ExpiresOn: b.ExpiresOn, Cost: b.Cost}); err != nil {
					return err
				}
			}
			if left > 0 {
				if _, err := stock.Apply(ctx, tx, stock.Move{StoreID: target, BusinessID: businessID, ProductID: l.product, Change: left,
					Reason: reason, RefType: "transfer", RefID: id, UserID: userID, Cost: l.cost}); err != nil {
					return err
				}
			}
			if in != nil {
				if _, err := tx.Exec(ctx, `UPDATE retail_transfer_lines SET received_milli = $3 WHERE transfer_id = $1 AND product_id = $2`,
					id, l.product, got); err != nil {
					return err
				}
			}
		}
		newStatus := "received"
		if in == nil {
			newStatus = "cancelled"
		}
		_, err = tx.Exec(ctx, `UPDATE retail_transfers SET status = $2, received_by = $3, received_at = now() WHERE id = $1`, id, newStatus, userID)
		return err
	})
	if err != nil {
		return Transfer{}, err
	}
	return s.transfer(ctx, storeID, id)
}
