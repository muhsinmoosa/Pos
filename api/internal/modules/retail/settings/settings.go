// Package settings holds a business's retail settings (discount approvals, weighing-scale labels, expiry rules)
// and decodes weighing-scale EAN-13 labels.
package settings

import (
	"context"
	"errors"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
	"github.com/muhsinmoosa/pos/api/internal/module"
)

// Scale describes the labels a shop's weighing scales print: EAN-13 starting with one of Prefixes (two digits,
// usually 20–29), then the product's PLU in ItemDigits digits, then the weight (thousandths of the unit after
// scaling by Decimals) or the price (minor units), then the check digit.
type Scale struct {
	Prefixes   []string `json:"prefixes"`
	ItemDigits int      `json:"itemDigits"`
	Embeds     string   `json:"embeds"`   // weight | price
	Decimals   int      `json:"decimals"` // weight decimals on the label (3: 01250 = 1.250 kg)
}

type Settings struct {
	// Manual discounts (line and bill) above this share of the bill need a manager; 10000 = never.
	DiscountApprovalBps int    `json:"discountApprovalBps"`
	Scale               Scale  `json:"scale"`
	NearExpiryDays      int    `json:"nearExpiryDays"`
	ExpiredPolicy       string `json:"expiredPolicy"` // block | warn: selling stock whose batch has expired
}

func Defaults() Settings {
	return Settings{DiscountApprovalBps: 1000, Scale: Scale{Prefixes: []string{}, ItemDigits: 5, Embeds: "weight", Decimals: 3},
		NearExpiryDays: 30, ExpiredPolicy: "block"}
}

// Load returns a business's settings (the defaults until they are saved).
func Load(ctx context.Context, q module.Querier, businessID string) (Settings, error) {
	st := Defaults()
	err := q.QueryRow(ctx, `SELECT discount_approval_bps, scale_prefixes, scale_item_digits, scale_embeds, scale_decimals,
		near_expiry_days, expired_policy FROM retail_settings WHERE business_id = $1`, businessID).
		Scan(&st.DiscountApprovalBps, &st.Scale.Prefixes, &st.Scale.ItemDigits, &st.Scale.Embeds, &st.Scale.Decimals,
			&st.NearExpiryDays, &st.ExpiredPolicy)
	if errors.Is(err, pgx.ErrNoRows) {
		return Defaults(), nil
	}
	return st, err
}

func (st *Settings) Clean() error {
	if st.DiscountApprovalBps < 0 || st.DiscountApprovalBps > 10000 {
		return apperr.Invalidf("discountApprovalBps", "0–10000 basis points")
	}
	seen := map[string]bool{}
	prefixes := []string{}
	for _, p := range st.Scale.Prefixes {
		p = strings.TrimSpace(p)
		if len(p) != 2 || !digits(p) {
			return apperr.Invalidf("scale.prefixes", "two digits each, such as 21")
		}
		if !seen[p] {
			seen[p] = true
			prefixes = append(prefixes, p)
		}
	}
	st.Scale.Prefixes = prefixes
	if st.Scale.ItemDigits == 0 {
		st.Scale.ItemDigits = 5
	}
	if st.Scale.ItemDigits < 4 || st.Scale.ItemDigits > 6 {
		return apperr.Invalidf("scale.itemDigits", "4, 5 or 6")
	}
	if st.Scale.Embeds == "" {
		st.Scale.Embeds = "weight"
	}
	if st.Scale.Embeds != "weight" && st.Scale.Embeds != "price" {
		return apperr.Invalidf("scale.embeds", "weight or price")
	}
	if st.Scale.Decimals < 0 || st.Scale.Decimals > 3 {
		return apperr.Invalidf("scale.decimals", "0–3")
	}
	if st.NearExpiryDays < 0 || st.NearExpiryDays > 365 {
		return apperr.Invalidf("nearExpiryDays", "0–365")
	}
	if st.ExpiredPolicy == "" {
		st.ExpiredPolicy = "block"
	}
	if st.ExpiredPolicy != "block" && st.ExpiredPolicy != "warn" {
		return apperr.Invalidf("expiredPolicy", "block or warn")
	}
	return nil
}

// Save stores a business's settings (the caller checks permissions).
func Save(ctx context.Context, q interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}, businessID string, st Settings) error {
	_, err := q.Exec(ctx, `INSERT INTO retail_settings (business_id, discount_approval_bps, scale_prefixes, scale_item_digits,
		scale_embeds, scale_decimals, near_expiry_days, expired_policy) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (business_id) DO UPDATE SET discount_approval_bps = $2, scale_prefixes = $3, scale_item_digits = $4,
		scale_embeds = $5, scale_decimals = $6, near_expiry_days = $7, expired_policy = $8, updated_at = now()`,
		businessID, st.DiscountApprovalBps, st.Scale.Prefixes, st.Scale.ItemDigits, st.Scale.Embeds, st.Scale.Decimals,
		st.NearExpiryDays, st.ExpiredPolicy)
	return err
}

// Label is a decoded scale label: the PLU and either a weight (Milli, thousandths of the product's unit) or a price.
type Label struct {
	PLU     string `json:"plu"`
	Milli   int64  `json:"milli"`
	Price   int64  `json:"price"`
	IsPrice bool   `json:"isPrice"`
}

func digits(s string) bool {
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return s != ""
}

// CheckDigitOK checks an EAN-13 code's last digit.
func CheckDigitOK(code string) bool {
	if len(code) != 13 || !digits(code) {
		return false
	}
	sum := 0
	for i := range 12 {
		d := int(code[i] - '0')
		if i%2 == 1 {
			d *= 3
		}
		sum += d
	}
	return (10-sum%10)%10 == int(code[12]-'0')
}

// NormalizePLU drops leading zeros ("00042" and "42" are the same item code).
func NormalizePLU(s string) string {
	s = strings.TrimLeft(strings.TrimSpace(s), "0")
	if s == "" {
		return "0"
	}
	return s
}

// Decode reads a scale label; ok is false when the code isn't one.
func (sc Scale) Decode(code string) (Label, bool) {
	code = strings.TrimSpace(code)
	if !CheckDigitOK(code) {
		return Label{}, false
	}
	match := false
	for _, p := range sc.Prefixes {
		match = match || strings.HasPrefix(code, p)
	}
	if !match || sc.ItemDigits < 4 || sc.ItemDigits > 6 {
		return Label{}, false
	}
	item := code[2 : 2+sc.ItemDigits]
	value, err := strconv.ParseInt(code[2+sc.ItemDigits:12], 10, 64)
	if err != nil {
		return Label{}, false
	}
	l := Label{PLU: NormalizePLU(item)}
	if sc.Embeds == "price" {
		l.IsPrice, l.Price = true, value
		return l, value > 0
	}
	l.Milli = value
	for range 3 - sc.Decimals {
		l.Milli *= 10
	}
	return l, l.Milli > 0
}
