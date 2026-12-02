package business

import (
	"context"
	"io"

	"github.com/muhsinmoosa/pos/api/internal/business/accounting"
)

// Accounting export: the same documents the reports use, plus dues customers paid, as vouchers for Tally (XML) or
// any other ledger (journal CSV), with the business's ledger names (AccountingSettings).

func (s *Service) vouchers(ctx context.Context, userID string, rq ReportQuery) ([]accounting.Voucher, string, string, error) {
	docs, currency, err := s.documents(ctx, userID, rq)
	if err != nil {
		return nil, "", "", err
	}
	g, err := s.growth(ctx, s.pool, rq.BusinessID)
	if err != nil {
		return nil, "", "", err
	}
	var name, legal string
	if err := s.pool.QueryRow(ctx, `SELECT name, legal_name FROM businesses WHERE id = $1`, rq.BusinessID).Scan(&name, &legal); err != nil {
		return nil, "", "", err
	}
	company := g.Accounting.Company
	if company == "" {
		company = legal
	}
	if company == "" {
		company = name
	}
	rows, err := s.pool.Query(ctx, `SELECT l.created_at, l.id, c.name, l.method, -l.amount FROM customer_ledger l
		JOIN customers c ON c.id = l.customer_id
		WHERE c.business_id = $1 AND l.kind = 'payment' AND l.created_at >= $2 AND l.created_at < $3
		AND ($4 = '' OR l.store_id::text = $4) ORDER BY l.id`, rq.BusinessID, rq.From, rq.To, rq.StoreID)
	if err != nil {
		return nil, "", "", err
	}
	defer rows.Close()
	var receipts []accounting.Receipt
	for rows.Next() {
		var r accounting.Receipt
		var id int64
		if err := rows.Scan(&r.Date, &id, &r.Customer, &r.Method, &r.Amount); err != nil {
			return nil, "", "", err
		}
		r.No = "DUES-" + itoa(id)
		receipts = append(receipts, r)
	}
	if err := rows.Err(); err != nil {
		return nil, "", "", err
	}
	return accounting.Build(docs, receipts, g.Accounting.Ledgers), currency, company, nil
}

// TallyXML writes the period's sales, credit notes and receipts as a Tally import file.
func (s *Service) TallyXML(ctx context.Context, userID string, rq ReportQuery, w io.Writer) error {
	vs, currency, company, err := s.vouchers(ctx, userID, rq)
	if err != nil {
		return err
	}
	return accounting.WriteTally(w, company, currency, vs, s.businessLocation(ctx, rq.BusinessID, rq.StoreID))
}

// JournalCSV writes the same vouchers as a journal (one row per ledger line).
func (s *Service) JournalCSV(ctx context.Context, userID string, rq ReportQuery, w io.Writer) error {
	vs, currency, _, err := s.vouchers(ctx, userID, rq)
	if err != nil {
		return err
	}
	return accounting.WriteCSV(w, currency, vs, s.businessLocation(ctx, rq.BusinessID, rq.StoreID))
}
