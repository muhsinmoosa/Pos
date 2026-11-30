// Package authz checks permissions with OpenFGA. The model is model.fga (tests: model.fga.yaml).
//
// Tuple changes are never written to OpenFGA directly from a request: services call Enqueue inside their
// Postgres transaction (fga_outbox), so the permission change commits or rolls back with the business change,
// and the Outbox applies the rows (right after commit via Flush, and in the background as a safety net).
package authz

import (
	"context"
	"fmt"

	"github.com/muhsinmoosa/pos/api/internal/apperr"
)

// ErrDenied is apperr.ErrForbidden (HTTP 403).
var ErrDenied = apperr.ErrForbidden

// PlatformObject is the single object platform operators' roles hang off.
const PlatformObject = "platform:pos"

type Relation string

// Platform.
const (
	CanManagePlans      Relation = "can_manage_plans"
	CanViewBusinesses   Relation = "can_view_businesses"
	PlatformAdminRole   Relation = "admin"
	PlatformSupportRole Relation = "support"
)

// Business.
const (
	CanManageBilling  Relation = "can_manage_billing"
	CanManageBusiness Relation = "can_manage_business"
	CanManageStaff    Relation = "can_manage_staff"
	CanManageStores   Relation = "can_manage_stores"
	CanManageCatalog  Relation = "can_manage_catalog"
	CanView           Relation = "can_view"
)

// Store (CanManageStaff and CanView also exist on store).
const (
	CanManageStore     Relation = "can_manage_store"
	CanManageInventory Relation = "can_manage_inventory"
	CanRefund          Relation = "can_refund"
	CanViewReports     Relation = "can_view_reports"
	CanSell            Relation = "can_sell"
)

func User(id string) string     { return "user:" + id }
func Business(id string) string { return "business:" + id }
func Store(id string) string    { return "store:" + id }

// Checker answers permission checks.
type Checker interface {
	Check(ctx context.Context, user, relation, object string) (bool, error)
}

// Tuple is one OpenFGA relationship tuple.
type Tuple struct {
	User, Relation, Object string
}

// Writer applies tuple changes (OpenFGA, or the in-memory fake in tests).
type Writer interface {
	Apply(ctx context.Context, writes, deletes []Tuple) error
}

// Authorizer is what services use.
type Authorizer interface {
	Checker
	Writer
}

// Require returns apperr-compatible ErrForbidden when the user lacks the relation.
func Require(ctx context.Context, c Checker, userID string, rel Relation, object string) error {
	ok, err := c.Check(ctx, User(userID), string(rel), object)
	if err != nil {
		return fmt.Errorf("authz check %s %s: %w", rel, object, err)
	}
	if !ok {
		return ErrDenied
	}
	return nil
}
