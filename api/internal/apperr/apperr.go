// Package apperr holds the API's error kinds and writes them as JSON ({"error": code, ...}).
package apperr

import (
	"errors"
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

var (
	ErrNotFound  = errors.New("not found")
	ErrForbidden = errors.New("forbidden")
)

// Invalid is bad input; Field names the JSON field at fault.
type Invalid struct {
	Field   string
	Message string
	// Amount, when set, is a money amount the client needs (e.g. what a guest still owes), sent as "amount".
	Amount *int64
}

func (e *Invalid) Error() string { return e.Field + ": " + e.Message }

func Invalidf(field, msg string) error { return &Invalid{Field: field, Message: msg} }

// Conflict is a uniqueness clash (barcode in use, …).
type Conflict struct {
	Field   string
	Message string
}

func (e *Conflict) Error() string { return e.Message }

// PlanLimit: the business plan doesn't allow more of Limit. Answered with 402 so apps can offer an upgrade.
type PlanLimit struct {
	Limit string // "stores" | "active_products"
	Max   int
}

func (e *PlanLimit) Error() string { return "plan limit reached: " + e.Limit }

// Write answers with the error's status and JSON body. Unknown errors are logged and hidden.
func Write(c *gin.Context, err error) {
	var inv *Invalid
	var conf *Conflict
	var lim *PlanLimit
	switch {
	case errors.Is(err, ErrNotFound) || errors.Is(err, pgx.ErrNoRows):
		c.AbortWithStatusJSON(http.StatusNotFound, gin.H{"error": "not_found"})
	case errors.Is(err, ErrForbidden):
		c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "forbidden"})
	case errors.As(err, &inv):
		body := gin.H{"error": "invalid", "field": inv.Field, "message": inv.Message}
		if inv.Amount != nil {
			body["amount"] = *inv.Amount
		}
		c.AbortWithStatusJSON(http.StatusUnprocessableEntity, body)
	case errors.As(err, &conf):
		c.AbortWithStatusJSON(http.StatusConflict, gin.H{"error": "conflict", "field": conf.Field, "message": conf.Message})
	case errors.As(err, &lim):
		c.AbortWithStatusJSON(http.StatusPaymentRequired, gin.H{
			"error": "plan_limit", "limit": lim.Limit, "max": lim.Max,
			"message": "Your plan's limit is reached. Upgrade to Pro for more.",
		})
	default:
		slog.Error("request failed", "method", c.Request.Method, "path", c.FullPath(), "err", err)
		c.AbortWithStatusJSON(http.StatusInternalServerError, gin.H{"error": "internal"})
	}
}

// Reply writes v with status, or the error.
func Reply(c *gin.Context, status int, v any, err error) {
	if err != nil {
		Write(c, err)
		return
	}
	if v == nil {
		c.Status(status)
		return
	}
	c.JSON(status, v)
}

// Bind decodes the JSON body; a malformed body is an Invalid error.
func Bind(c *gin.Context, v any) error {
	if err := c.ShouldBindJSON(v); err != nil {
		return Invalidf("body", "malformed JSON: "+err.Error())
	}
	return nil
}

// UniqueViolation returns the constraint name when err is a Postgres unique violation.
func UniqueViolation(err error) (string, bool) {
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" {
		return pg.ConstraintName, true
	}
	return "", false
}

// IsUUID reports whether s looks like a UUID (path params are checked before reaching Postgres).
func IsUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i, r := range s {
		switch i {
		case 8, 13, 18, 23:
			if r != '-' {
				return false
			}
		default:
			if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f' || r >= 'A' && r <= 'F') {
				return false
			}
		}
	}
	return true
}
