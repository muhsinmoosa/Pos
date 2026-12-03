// Package perm names the retail module's OpenFGA relations (defined in retail.fga).
package perm

import "github.com/muhsinmoosa/pos/api/internal/authz"

// Business.
const (
	CanManageCatalog authz.Relation = "can_manage_catalog"
	CanManageChain                  = authz.CanManageChain // core: head office of a chain
)

// Store.
const (
	CanSell            authz.Relation = "can_sell"
	CanManageInventory authz.Relation = "can_manage_inventory"
	CanRefund          authz.Relation = "can_refund"
	// Promotions for one store, when the chain rules allow it.
	CanRunStorePromotions authz.Relation = "can_run_store_promotions"
	CanViewReports                       = authz.CanViewReports // core relation, shared by every module
)
