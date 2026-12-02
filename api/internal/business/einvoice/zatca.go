package einvoice

import (
	"encoding/base64"
	"time"

	"github.com/muhsinmoosa/pos/api/internal/business/minor"
)

// ZatcaQR is the QR text of a Saudi simplified tax invoice (ZATCA phase 1): base64 of five TLV fields — seller
// name, VAT registration number, time stamp, invoice total with VAT, and the VAT. Values over 255 bytes are cut.
func ZatcaQR(seller, vatNo string, at time.Time, total, vat int64, currency string) string {
	var b []byte
	for i, v := range []string{seller, vatNo, at.UTC().Format("2006-01-02T15:04:05Z"), minor.Format(total, currency), minor.Format(vat, currency)} {
		if len(v) > 255 {
			v = v[:255]
		}
		b = append(b, byte(i+1), byte(len(v)))
		b = append(b, v...)
	}
	return base64.StdEncoding.EncodeToString(b)
}
