package accounting

import (
	"encoding/csv"
	"encoding/xml"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/business/minor"
)

func esc(s string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

// WriteTally writes the vouchers as a Tally "Import Data" envelope. Debits are negative amounts with
// ISDEEMEDPOSITIVE Yes, the way Tally exports them. Dates are in loc (the store's time zone).
func WriteTally(w io.Writer, company, currency string, vs []Voucher, loc *time.Location) error {
	var b strings.Builder
	b.WriteString("<ENVELOPE>\n<HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>\n<BODY><IMPORTDATA>\n")
	b.WriteString("<REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME><STATICVARIABLES><SVCURRENTCOMPANY>" + esc(company) +
		"</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC>\n<REQUESTDATA>\n")
	for _, v := range vs {
		date := v.Date.In(loc).Format("20060102")
		fmt.Fprintf(&b, "<TALLYMESSAGE xmlns:UDF=\"TallyUDF\">\n<VOUCHER VCHTYPE=\"%s\" ACTION=\"Create\" OBJVIEW=\"Accounting Voucher View\">\n", esc(v.Type))
		fmt.Fprintf(&b, "<DATE>%s</DATE><EFFECTIVEDATE>%s</EFFECTIVEDATE><VOUCHERTYPENAME>%s</VOUCHERTYPENAME><VOUCHERNUMBER>%s</VOUCHERNUMBER>\n",
			date, date, esc(v.Type), esc(v.No))
		fmt.Fprintf(&b, "<PARTYLEDGERNAME>%s</PARTYLEDGERNAME><NARRATION>%s</NARRATION><PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW>\n",
			esc(v.Party), esc(v.Narration))
		for _, e := range v.Entries {
			deemed := "No"
			if e.Amount > 0 {
				deemed = "Yes"
			}
			fmt.Fprintf(&b, "<ALLLEDGERENTRIES.LIST><LEDGERNAME>%s</LEDGERNAME><ISDEEMEDPOSITIVE>%s</ISDEEMEDPOSITIVE><AMOUNT>%s</AMOUNT></ALLLEDGERENTRIES.LIST>\n",
				esc(e.Ledger), deemed, minor.Format(-e.Amount, currency))
		}
		b.WriteString("</VOUCHER>\n</TALLYMESSAGE>\n")
	}
	b.WriteString("</REQUESTDATA>\n</IMPORTDATA></BODY>\n</ENVELOPE>\n")
	_, err := io.WriteString(w, b.String())
	return err
}

// WriteCSV writes a journal: one row per ledger line, debit or credit, for any accounting package.
func WriteCSV(w io.Writer, currency string, vs []Voucher, loc *time.Location) error {
	cw := csv.NewWriter(w)
	_ = cw.Write([]string{"date", "voucher_type", "voucher_no", "party", "ledger", "debit", "credit", "narration"})
	for _, v := range vs {
		for _, e := range v.Entries {
			dr, cr := "", ""
			if e.Amount > 0 {
				dr = minor.Format(e.Amount, currency)
			} else {
				cr = minor.Format(-e.Amount, currency)
			}
			_ = cw.Write([]string{v.Date.In(loc).Format("2006-01-02"), v.Type, v.No, v.Party, e.Ledger, dr, cr, v.Narration})
		}
	}
	cw.Flush()
	return cw.Error()
}
