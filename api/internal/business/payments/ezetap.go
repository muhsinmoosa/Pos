package payments

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/muhsinmoosa/pos/api/internal/business/minor"
)

// Ezetap is Razorpay POS's push-to-pay ("p2p") API for Ezetap Android card machines: the till pushes the amount to
// a device, the device takes the card, and the till polls the request's status.
//
// NOT verified against a public doc page: Razorpay no longer publishes the Ezetap p2p docs (their current docs
// describe a different "POS Unified API"). Paths and fields come from Ezetap's integration kit as we know it; check
// them with Razorpay POS before going live:
//   - POST {base}/api/3.0/p2padapter/pay    {username, appKey, amount (rupees, decimal text), externalRefNumber,
//     customerMobileNumber, pushTo: {deviceId: "<serial>|ezetap_android"}, mode: "CARD"}
//     → {success, p2pRequestId, messageCode, message, errorCode, errorMessage}
//   - POST {base}/api/3.0/p2padapter/status {username, appKey, origP2pRequestId}
//     → {success, messageCode, status (AUTHORIZED, FAILED, VOIDED…), message, errorCode, errorMessage}
//   - POST {base}/api/3.0/p2padapter/cancel {username, appKey, origP2pRequestId, pushTo: {deviceId}}
//
// Hosts: https://demo.ezetap.com (test), https://www.ezetap.com (production).
type Ezetap struct {
	BaseURL string
	HTTP    *http.Client
}

func (Ezetap) Fields() []Field {
	return []Field{
		{Name: "username", Label: "API user name"},
		{Name: "appKey", Label: "App key", Secret: true},
		{Name: "deviceId", Label: "Device serial number", Device: true},
	}
}

type ezeReply struct {
	Success      bool   `json:"success"`
	P2PRequestID string `json:"p2pRequestId"`
	MessageCode  string `json:"messageCode"`
	Message      string `json:"message"`
	Status       string `json:"status"`
	ErrorCode    string `json:"errorCode"`
	ErrorMessage string `json:"errorMessage"`
}

func (r ezeReply) err() error {
	msg := strings.TrimSpace(r.ErrorMessage)
	if msg == "" {
		msg = strings.TrimSpace(r.Message)
	}
	if msg == "" {
		msg = "request refused"
	}
	if r.ErrorCode != "" {
		msg += " (" + r.ErrorCode + ")"
	}
	return fmt.Errorf("%s", msg)
}

// deviceID adds the Android suffix Ezetap expects when the setting holds only the serial number.
func deviceID(d string) string {
	if strings.Contains(d, "|") {
		return d
	}
	return d + "|ezetap_android"
}

func (e Ezetap) call(ctx context.Context, a Account, op string, body map[string]any) (ezeReply, error) {
	var r ezeReply
	if err := need(a.Creds, "username", "appKey"); err != nil {
		return r, err
	}
	body["username"] = a.Creds["username"]
	body["appKey"] = a.Creds["appKey"]
	err := postJSON(ctx, e.HTTP, strings.TrimRight(e.BaseURL, "/")+"/api/3.0/p2padapter/"+op, body, &r)
	return r, err
}

func (e Ezetap) Start(ctx context.Context, a Account, c Charge) (string, error) {
	if c.Currency != "INR" {
		return "", fmt.Errorf("Razorpay POS terminals take INR only")
	}
	if err := need(a.Device, "deviceId"); err != nil {
		return "", err
	}
	r, err := e.call(ctx, a, "pay", map[string]any{
		"amount":            minor.Format(c.Amount, c.Currency),
		"externalRefNumber": txnNumber(c),
		"pushTo":            map[string]string{"deviceId": deviceID(a.Device["deviceId"])},
		"mode":              "CARD",
	})
	if err != nil {
		return "", err
	}
	if !r.Success || r.P2PRequestID == "" {
		return "", r.err()
	}
	return r.P2PRequestID, nil
}

func (e Ezetap) Status(ctx context.Context, a Account, _ Charge, ref string) (string, string, error) {
	r, err := e.call(ctx, a, "status", map[string]any{"origP2pRequestId": ref})
	if err != nil {
		return "", "", err
	}
	if !r.Success && r.MessageCode == "" {
		return "", "", r.err()
	}
	st, msg := ezeStatus(r)
	return st, msg, nil
}

// ezeStatus maps a status reply: the request's messageCode says where it is; once the device is done, status says
// how the card payment went.
func ezeStatus(r ezeReply) (string, string) {
	msg := r.Message
	if msg == "" {
		msg = r.ErrorMessage
	}
	code := strings.ToUpper(r.MessageCode)
	switch {
	case code == "P2P_DEVICE_TXN_DONE":
		switch strings.ToUpper(r.Status) {
		case "AUTHORIZED", "SETTLED", "CAPTURED":
			return Succeeded, msg
		case "VOIDED", "REVERSED", "REFUNDED":
			return Cancelled, msg
		case "", "PENDING":
			return Pending, msg
		}
		return Failed, msg
	case strings.Contains(code, "CANCEL"):
		return Cancelled, msg
	case strings.Contains(code, "EXPIRED"), strings.Contains(code, "TIMEOUT"):
		return Failed, "Timed out on the terminal"
	case strings.Contains(code, "FAILED"), strings.Contains(code, "DECLINED"):
		return Failed, msg
	}
	return Pending, msg // P2P_STATUS_QUEUED, P2P_DEVICE_RECEIVED, P2P_STATUS_IN_DEVICE…
}

func (e Ezetap) Cancel(ctx context.Context, a Account, _ Charge, ref string) error {
	r, err := e.call(ctx, a, "cancel", map[string]any{
		"origP2pRequestId": ref,
		"pushTo":           map[string]string{"deviceId": deviceID(a.Device["deviceId"])},
	})
	if err != nil {
		return err
	}
	if !r.Success {
		return r.err()
	}
	return nil
}
