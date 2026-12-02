// Package accounting turns the modules' documents (invoices, credit notes) and the dues customers paid into
// double-entry vouchers, and writes them as Tally XML (Import Data → Vouchers) or a generic journal CSV that other
// ledgers (Zoho Books, QuickBooks, Xero) import. Ledger names are the business's own (Ledgers).
package accounting

import (
	"sort"
	"strings"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Ledgers maps what a posting is (a role) to the ledger name in the books. Roles: sales, sales_returns, cash, card,
// upi, bank, cheque, other, account (credit sales without a named customer), points, voucher, round_off, charges,
// and tax:<component> (tax:CGST, tax:VAT…). Missing roles use DefaultLedger.
type Ledgers map[string]string

// Roles lists the roles the settings screen offers, in order (tax components are added per business).
var Roles = []string{"sales", "sales_returns", "cash", "card", "upi", "bank", "cheque", "other", "account", "points", "voucher", "round_off", "charges"}

var defaults = map[string]string{"sales": "Sales", "sales_returns": "Sales Returns", "cash": "Cash", "card": "Card Receipts",
	"upi": "UPI Receipts", "bank": "Bank", "cheque": "Cheques in Hand", "other": "Other Receipts", "account": "Sundry Debtors",
	"points": "Loyalty Points Redeemed", "voucher": "Gift Vouchers", "round_off": "Round Off", "charges": "Service Charges"}

// DefaultLedger is the ledger name used when a role isn't mapped.
func DefaultLedger(role string) string {
	if n, ok := defaults[role]; ok {
		return n
	}
	if comp, ok := strings.CutPrefix(role, "tax:"); ok {
		return "Output " + comp
	}
	return "Other Receipts"
}

func (l Ledgers) Name(role string) string {
	if n := strings.TrimSpace(l[role]); n != "" {
		return n
	}
	return DefaultLedger(role)
}

// Entry is one ledger line of a voucher; Amount > 0 is a debit, < 0 a credit.
type Entry struct {
	Ledger string
	Amount int64
}

type Voucher struct {
	Type      string // Sales, Credit Note, Receipt
	Date      time.Time
	No        string
	Party     string
	Narration string
	Entries   []Entry
}

// Receipt is money a customer paid against their account (dues).
type Receipt struct {
	Date     time.Time
	No       string
	Customer string
	Method   string
	Amount   int64
}

func (v *Voucher) add(ledger string, amount int64) {
	if amount == 0 {
		return
	}
	for i := range v.Entries {
		if v.Entries[i].Ledger == ledger {
			v.Entries[i].Amount += amount
			return
		}
	}
	v.Entries = append(v.Entries, Entry{Ledger: ledger, Amount: amount})
}

func (l Ledgers) method(m string) string {
	switch m {
	case "cash", "card", "upi", "bank", "cheque", "points", "voucher":
		return l.Name(m)
	}
	return l.Name("other")
}

// Build makes balanced vouchers: a sale credits sales (taxable value), each tax component, charges and round-off,
// and debits each payment method; what was put on the customer's account (or not paid) is debited to the party.
// Credit notes are the mirror image. Receipts debit the method and credit the customer.
func Build(docs []module.Document, receipts []Receipt, l Ledgers) []Voucher {
	var out []Voucher
	for _, d := range docs {
		party := strings.TrimSpace(d.CustomerName)
		if party == "" {
			party = l.Name("cash")
		}
		v := Voucher{Type: "Sales", Date: d.Date, No: d.No, Party: party, Narration: d.Module + " " + d.Channel}
		sign, salesRole := int64(1), "sales"
		if d.Kind == "credit_note" {
			v.Type, sign, salesRole = "Credit Note", -1, "sales_returns"
			if d.OriginalNo != "" {
				v.Narration += " against " + d.OriginalNo
			}
		}
		var linesTotal int64
		for _, ln := range d.Lines {
			linesTotal += ln.Total
			v.add(l.Name(salesRole), -sign*ln.Taxable)
			var comps int64
			for _, c := range ln.Components {
				v.add(l.Name("tax:"+c.Name), -sign*c.Amount)
				comps += c.Amount
			}
			// Line tax not split into components (old single-rate items).
			if rest := ln.Tax - comps; rest != 0 {
				v.add(l.Name("tax:Tax"), -sign*rest)
			}
		}
		v.add(l.Name("charges"), -sign*(d.Total-linesTotal-d.RoundOff))
		v.add(l.Name("round_off"), -sign*d.RoundOff)
		var paid int64
		for _, p := range d.Payments {
			paid += p.Amount
			if p.Method == "account" {
				v.add(partyLedger(d, l), sign*p.Amount)
				continue
			}
			v.add(l.method(p.Method), sign*p.Amount)
		}
		v.add(partyLedger(d, l), sign*(d.Total-paid)) // unpaid, or change given from an overpayment
		out = append(out, v)
	}
	for _, r := range receipts {
		v := Voucher{Type: "Receipt", Date: r.Date, No: r.No, Party: r.Customer, Narration: "Dues received by " + r.Method}
		v.add(l.method(r.Method), r.Amount)
		v.add(r.Customer, -r.Amount)
		out = append(out, v)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Date.Before(out[j].Date) })
	return out
}

func partyLedger(d module.Document, l Ledgers) string {
	if n := strings.TrimSpace(d.CustomerName); n != "" {
		return n
	}
	return l.Name("account")
}
