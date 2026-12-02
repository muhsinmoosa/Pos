package einvoice

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// GSP talks to a GST Suvidha Provider that exposes the IRP's own API (most do, under their base URL). Each GSP
// signs requests its own way; this one sends the common client_id/client_secret/gstin/user_name headers plus an
// auth token, which covers the providers that issue a long-lived token. Configure it with EINVOICE_GSP_*.
type GSP struct {
	BaseURL      string
	ClientID     string
	ClientSecret string
	AuthToken    string
	HTTP         *http.Client
}

type gspReply struct {
	Status       json.RawMessage `json:"Status"`
	Data         json.RawMessage `json:"Data"`
	ErrorDetails []struct {
		ErrorCode    string `json:"ErrorCode"`
		ErrorMessage string `json:"ErrorMessage"`
	} `json:"ErrorDetails"`
}

func (g GSP) post(ctx context.Context, r Request, path string, body any, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(g.BaseURL, "/")+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("client_id", g.ClientID)
	req.Header.Set("client_secret", g.ClientSecret)
	req.Header.Set("gstin", r.Seller.TaxID)
	req.Header.Set("user_name", r.UserName)
	req.Header.Set("authtoken", g.AuthToken)
	hc := g.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	res, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	var rep gspReply
	if err := json.Unmarshal(data, &rep); err != nil {
		return fmt.Errorf("e-invoice provider: HTTP %d", res.StatusCode)
	}
	if strings.Trim(string(rep.Status), `"`) != "1" {
		msg := fmt.Sprintf("HTTP %d", res.StatusCode)
		if len(rep.ErrorDetails) > 0 {
			msg = rep.ErrorDetails[0].ErrorCode + " " + rep.ErrorDetails[0].ErrorMessage
		}
		return fmt.Errorf("%w: %s", ErrRejected, msg)
	}
	// Data is a JSON object, or a string holding one.
	var s string
	if json.Unmarshal(rep.Data, &s) == nil {
		rep.Data = json.RawMessage(s)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(rep.Data, out)
}

func (g GSP) Generate(ctx context.Context, r Request) (Result, error) {
	if err := check(r); err != nil {
		return Result{}, err
	}
	var d struct {
		Irn          string      `json:"Irn"`
		AckNo        json.Number `json:"AckNo"`
		AckDt        string      `json:"AckDt"`
		SignedQRCode string      `json:"SignedQRCode"`
	}
	if err := g.post(ctx, r, "/eicore/v1.03/Invoice", Payload(r), &d); err != nil {
		return Result{}, err
	}
	at, err := time.ParseInLocation("2006-01-02 15:04:05", d.AckDt, ist)
	if err != nil {
		at = time.Now()
	}
	return Result{IRN: d.Irn, AckNo: d.AckNo.String(), AckDate: at, SignedQR: d.SignedQRCode}, nil
}

// Cancel reasons of the IRP: 1 duplicate, 2 data entry mistake, 3 order cancelled, 4 other.
func (g GSP) Cancel(ctx context.Context, r Request, irn, reason string) error {
	return g.post(ctx, r, "/eicore/v1.03/Invoice/Cancel", map[string]any{"Irn": irn, "CnlRsn": "4", "CnlRem": truncate(reason, 100)}, nil)
}

func (g GSP) EWayBill(ctx context.Context, r Request, irn string, in EWayInput) (EWayResult, error) {
	modes := map[string]string{"road": "1", "rail": "2", "air": "3", "ship": "4"}
	mode := modes[in.TransportMode]
	if mode == "" {
		mode = "1"
	}
	var d struct {
		EwbNo        json.Number `json:"EwbNo"`
		EwbDt        string      `json:"EwbDt"`
		EwbValidTill string      `json:"EwbValidTill"`
	}
	body := map[string]any{"Irn": irn, "Distance": in.DistanceKm, "TransMode": mode, "TransId": in.TransporterID,
		"VehNo": in.VehicleNo, "VehType": "R"}
	if err := g.post(ctx, r, "/eiewb/v1.03/ewaybill", body, &d); err != nil {
		return EWayResult{}, err
	}
	parse := func(s string) time.Time {
		t, _ := time.ParseInLocation("2006-01-02 15:04:05", s, ist)
		return t
	}
	return EWayResult{No: d.EwbNo.String(), Date: parse(d.EwbDt), ValidUntil: parse(d.EwbValidTill)}, nil
}
