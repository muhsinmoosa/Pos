// Core types of the POS API (api/ in this repo): accounts, businesses, locations, staff, plans, modules.
// Module types live next to their clients (retail.ts, restaurant.ts). Keep in step with the Go handlers.
//
// Conventions
// - Money is an integer in minor units (paise, cents) of the business currency.
// - Quantities are decimal numbers with up to 3 places (1.25 kg). `unit` says what 1 means.
// - Tax rates are basis points: 500 = 5%, 1800 = 18%.
// - IDs are UUID strings. Sale and refund IDs are made by the client (offline-safe, idempotent).
// - Timestamps are RFC 3339 strings.

export type Plan = "free" | "pro";
export type BusinessRole = "owner" | "admin";
/** Module IDs this client knows. The server may offer more (GET /public/modules). */
export type ModuleId = "retail" | "restaurant";
/** Store roles: core "manager" plus each module's (retail: cashier; restaurant: waiter, kitchen, biller). */
export type StoreRole = "manager" | "cashier" | "waiter" | "kitchen" | "biller" | (string & {});
export type PaymentMethod = "cash" | "card" | "upi" | "other";

export interface User {
  id: string;
  email: string;
  name?: string;
}

/**
 * Limit keys: "stores" (core), "retail.active_products" (active products at a time), "restaurant.menu_items" (active dishes).
 * Modules may add more; names are in ModuleInfo.limits.
 */
export type LimitKey = "stores" | "retail.active_products" | "restaurant.menu_items" | (string & {});

export interface PlanInfo {
  id: Plan;
  name: string;
  /** limit key → maximum on this plan; null = unlimited. */
  limits: Record<LimitKey, number | null>;
}

export interface RoleInfo {
  id: StoreRole;
  name: string;
  description: string;
  /** Only business owners/admins give it (otherwise store managers can too). */
  elevated: boolean;
}

/** GET /public/modules — the first entry is the core (id "core"). */
export interface ModuleInfo {
  id: ModuleId | "core" | (string & {});
  name: string;
  description: string;
  roles: RoleInfo[];
  limits: { key: LimitKey; name: string }[];
}

export interface Business {
  id: string;
  name: string;
  currency: string; // ISO 4217, e.g. "INR"
  plan: Plan;
  /** Modules turned on for this business. Module routes answer 404 for the others. */
  modules: ModuleId[];
  /** limit key → maximum on the business's plan (null = unlimited). */
  limits: Record<LimitKey, number | null>;
  /** limit key → current count. */
  usage: Record<LimitKey, number>;
  pricesIncludeTax: boolean;
  receiptFooter: string;
  /** The caller's role on this business; undefined if they only work in some stores. */
  role?: BusinessRole;
  createdAt: string;
}

/** A location of a business: a shop, a branch, a restaurant outlet. */
export interface Store {
  id: string;
  businessId: string;
  name: string;
  code: string; // short code printed on receipts, e.g. "MAIN"
  address: string;
  phone: string;
  timezone: string; // IANA, e.g. "Asia/Kolkata"
  /** The caller's main role here: their business role (owner/admin) if any, else their first store role. */
  role: BusinessRole | StoreRole;
  /** The caller's store roles here (a waiter can also be a cashier). */
  roles: StoreRole[];
  createdAt: string;
}

export interface Me {
  user: User;
  businesses: Business[];
  stores: Store[];
  isPlatformAdmin: boolean;
}

export interface Member {
  userId: string;
  email: string;
  name: string;
  /** Main role (business: owner/admin; store: manager first). */
  role: BusinessRole | StoreRole;
  /** Store members: every role they hold here. */
  roles: (BusinessRole | StoreRole)[];
  createdAt: string;
}

export interface Page<T> {
  items: T[];
  total: number;
}

export interface AuthClientConfig {
  clientId: string;
  redirectUri: string;
}

/** GET /public/auth-config — OAuth 2.0 (Ory Hydra) settings for the native apps. */
export interface AuthConfig {
  issuer: string; // Hydra public URL
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  endSessionEndpoint: string;
  scopes: string[];
  clients: {
    desktop: AuthClientConfig;
    mobile: AuthClientConfig;
    web: AuthClientConfig;
  };
}

/** Error body for every non-2xx response. */
export interface ApiErrorBody {
  error:
    | "unauthorized"
    | "forbidden"
    | "not_found"
    | "invalid"
    | "conflict"
    | "plan_limit"
    | "internal";
  message?: string;
  /** For "invalid": the input field at fault. */
  field?: string;
  /** For "plan_limit": which limit and its maximum. HTTP 402. */
  limit?: LimitKey;
  max?: number;
  /** For some "invalid" answers, a money amount in minor units. Check-out refused with field "balance": > 0 the
   * guest still owes this much, < 0 they have overpaid it. */
  amount?: number;
}
