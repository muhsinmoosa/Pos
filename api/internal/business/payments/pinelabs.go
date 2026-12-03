package payments

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

// PineLabs talks to Pine Labs Plutus Cloud (cloud-based EDC integration): the till uploads a billed transaction for
// a device, the device shows the amount and takes the card, and the till polls the transaction's status.
//
// Checked against https://developer.pinelabs.com/in/instore/cloud-integration (read Dec 2026): the request fields
// of UploadBilledTransaction, GetStatus and CancelTransaction, Amount in paisa, ResponseCode 0 = success with
// PlutusTransactionReferenceID, TransactionData as Tag/Value pairs, the UAT host https://www.plutuscloudserviceuat.in:8201
// and the path prefix /API/CloudBasedIntegration/V1/ (seen on CancelTransactionForced).
// NOT verified (from Pine Labs integration kits we know, check with Pine Labs before going live): the paths
// UploadBilledTransaction, GetCloudBasedTxnStatus and CancelTransaction under that prefix, the production host,
// and the ResponseCode table beyond 0 (1001 "TXN UPLOADED" = waiting on the device, 1008 "TXN VOIDED"), so status
// is also read from ResponseMessage text.
type PineLabs struct {
	BaseURL string // e.g. https://www.plutuscloudservice.in:8201 (production), the UAT host above for tests
	HTTP    *http.Client
}

const pinePath = "/API/CloudBasedIntegration/V1/"

func (PineLabs) Fields() []Field {
	return []Field{
		{Name: "merchantId", Label: "Merchant ID"},
		{Name: "securityToken", Label: "Security token", Secret: true},
		{Name: "storeId", Label: "Store ID (at Pine Labs)", Device: true},
		{Name: "clientId", Label: "Client ID (the device)", Device: true},
	}
}

type pineReply struct {
	ResponseCode                 int    `json:"ResponseCode"`
	ResponseMessage              string `json:"ResponseMessage"`
	PlutusTransactionReferenceID int64  `json:"PlutusTransactionReferenceID"`
	TransactionData              []struct {
		Tag   string `json:"Tag"`
		Value string `json:"Value"`
	} `json:"TransactionData"`
}

func (p PineLabs) base(a Account) (map[string]any, error) {
	if err := need(a.Creds, "merchantId", "securityToken"); err != nil {
		return nil, err
	}
	if err := need(a.Device, "storeId", "clientId"); err != nil {
		return nil, err
	}
	return map[string]any{"MerchantID": num(a.Creds["merchantId"]), "SecurityToken": a.Creds["securityToken"],
		"StoreId": num(a.Device["storeId"]), "ClientId": num(a.Device["clientId"])}, nil
}

// num sends a numeric ID as a JSON number (as Pine Labs' samples do), anything else as text.
func num(s string) any {
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		return n
	}
	return s
}

func (p PineLabs) call(ctx context.Context, op string, body map[string]any) (pineReply, error) {
	var r pineReply
	err := postJSON(ctx, p.HTTP, strings.TrimRight(p.BaseURL, "/")+pinePath+op, body, &r)
	return r, err
}

func (p PineLabs) Start(ctx context.Context, a Account, c Charge) (string, error) {
	if c.Currency != "INR" {
		return "", fmt.Errorf("Pine Labs terminals take INR only")
	}
	body, err := p.base(a)
	if err != nil {
		return "", err
	}
	body["TransactionNumber"] = txnNumber(c)
	body["SequenceNumber"] = 1
	body["AllowedPaymentMode"] = "1" // card
	body["Amount"] = c.Amount        // paisa
	body["UserID"] = ""
	body["AutoCancelDurationInMinutes"] = 5
	r, err := p.call(ctx, "UploadBilledTransaction", body)
	if err != nil {
		return "", err
	}
	if r.ResponseCode != 0 || r.PlutusTransactionReferenceID == 0 {
		return "", fmt.Errorf("%s (code %d)", strings.TrimSpace(r.ResponseMessage), r.ResponseCode)
	}
	return strconv.FormatInt(r.PlutusTransactionReferenceID, 10), nil
}

func (p PineLabs) Status(ctx context.Context, a Account, c Charge, ref string) (string, string, error) {
	body, err := p.base(a)
	if err != nil {
		return "", "", err
	}
	id, err := strconv.ParseInt(ref, 10, 64)
	if err != nil {
		return "", "", fmt.Errorf("bad Plutus reference %q", ref)
	}
	body["PlutusTransactionReferenceID"] = id
	r, err := p.call(ctx, "GetCloudBasedTxnStatus", body)
	if err != nil {
		return "", "", err
	}
	st, msg := pineStatus(r.ResponseCode, r.ResponseMessage)
	if st == "" {
		return "", "", fmt.Errorf("Pine Labs: %s (code %d)", msg, r.ResponseCode)
	}
	return st, msg, nil
}

// pineStatus maps a GetStatus reply. "" = an error about the request (bad reference, credentials): ask again later.
func pineStatus(code int, message string) (string, string) {
	m := strings.ToUpper(strings.TrimSpace(message))
	has := func(words ...string) bool {
		for _, w := range words {
			if strings.Contains(m, w) {
				return true
			}
		}
		return false
	}
	switch {
	case code == 0:
		return Succeeded, message
	case code == 1001 || has("UPLOADED", "PENDING", "IN PROGRESS", "INITIATED", "NOT YET"):
		return Pending, message
	case code == 1008 || has("CANCEL", "VOID"):
		return Cancelled, message
	case has("TIMEOUT", "TIMED OUT", "EXPIRED"):
		return Failed, "Timed out on the terminal"
	case has("INVALID", "SECURITY TOKEN", "NOT FOUND"):
		return "", message
	}
	return Failed, message
}

func (p PineLabs) Cancel(ctx context.Context, a Account, c Charge, ref string) error {
	body, err := p.base(a)
	if err != nil {
		return err
	}
	id, err := strconv.ParseInt(ref, 10, 64)
	if err != nil {
		return fmt.Errorf("bad Plutus reference %q", ref)
	}
	body["PlutusTransactionReferenceID"] = id
	body["Amount"] = c.Amount
	r, err := p.call(ctx, "CancelTransaction", body)
	if err != nil {
		return err
	}
	if r.ResponseCode != 0 {
		return fmt.Errorf("%s (code %d)", strings.TrimSpace(r.ResponseMessage), r.ResponseCode)
	}
	return nil
}

// txnNumber is the till's transaction number at the provider: the bill number plus the intent's start, so a second
// try for the same bill is a new transaction.
func txnNumber(c Charge) string {
	id := strings.ReplaceAll(c.ID, "-", "")
	if len(id) > 8 {
		id = id[:8]
	}
	if c.Ref == "" {
		return id
	}
	ref := c.Ref
	if len(ref) > 30 {
		ref = ref[:30]
	}
	return ref + "-" + id
}
