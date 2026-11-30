// Package perm names the retail module's OpenFGA relations (defined in retail.fga).
package perm

import "github.com/muhsinmoosa/pos/api/internal/authz"

// Business.
const CanManageCatalog authz.Relation = "can_manage_catalog"

// Store.
const (
	CanSell            authz.Relation = "can_sell"
	CanManageInventory authz.Relation = "can_manage_inventory"
	CanRefund          authz.Relation = "can_refund"
	CanViewReports     authz.Relation = "can_view_reports"
)
