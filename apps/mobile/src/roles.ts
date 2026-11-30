import type { Business, Store, StoreRole } from "@pos/api-client";

const rank: Record<StoreRole, number> = { cashier: 1, manager: 2, admin: 3, owner: 4 };

/** Effective role: business owner/admin outranks the store role. */
export function effectiveRole(store: Store | null, business: Business | null): StoreRole {
  const b = business?.role;
  if (b === "owner") return "owner";
  if (b === "admin") return "admin";
  return store?.role ?? "cashier";
}

export const atLeast = (role: StoreRole, min: StoreRole) => rank[role] >= rank[min];

export const can = {
  register: (_r: StoreRole) => true,
  sales: (_r: StoreRole) => true,
  inventory: (r: StoreRole) => atLeast(r, "manager"),
  reports: (r: StoreRole) => atLeast(r, "manager"),
  products: (r: StoreRole) => atLeast(r, "admin"),
  settings: (r: StoreRole) => atLeast(r, "admin"),
  refund: (r: StoreRole) => atLeast(r, "manager"),
};
