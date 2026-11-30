// Types for the POS API (api/ in this repo). Keep in step with the Go handlers.
//
// Conventions
// - Money is an integer in minor units (paise, cents) of the business currency.
// - Quantities are decimal numbers with up to 3 places (1.25 kg). `unit` says what 1 means.
// - Tax rates are basis points: 500 = 5%, 1800 = 18%.
// - IDs are UUID strings. Sale and refund IDs are made by the client (offline-safe, idempotent).
// - Timestamps are RFC 3339 strings.

export type Plan = "free" | "pro";
export type BusinessRole = "owner" | "admin";
export type StoreRole = "owner" | "admin" | "manager" | "cashier";
export type Unit = "each" | "kg" | "g" | "l" | "ml";
export type PaymentMethod = "cash" | "card" | "upi" | "other";
export type AdjustmentReason = "receive" | "count" | "damage" | "return" | "correction";

export interface User {
  id: string;
  email: string;
  name?: string;
}

export interface PlanInfo {
  id: Plan;
  name: string;
  /** null = unlimited */
  maxStores: number | null;
  /** null = unlimited. Active products at a time; inactive ones don't count. */
  maxActiveProducts: number | null;
}

export interface Usage {
  stores: number;
  activeProducts: number;
}

export interface Business {
  id: string;
  name: string;
  currency: string; // ISO 4217, e.g. "INR"
  plan: Plan;
  limits: PlanInfo;
  usage: Usage;
  pricesIncludeTax: boolean;
  receiptFooter: string;
  /** The caller's role on this business; undefined if they only work in some stores. */
  role?: BusinessRole;
  createdAt: string;
}

export interface Store {
  id: string;
  businessId: string;
  name: string;
  code: string; // short code printed on receipts, e.g. "MAIN"
  address: string;
  phone: string;
  timezone: string; // IANA, e.g. "Asia/Kolkata"
  /** The caller's effective role in this store. */
  role: StoreRole;
  createdAt: string;
}

export interface Me {
  user: User;
  businesses: Business[];
  stores: Store[];
  isPlatformAdmin: boolean;
}

export interface Category {
  id: string;
  businessId: string;
  name: string;
}

export interface Product {
  id: string;
  businessId: string;
  name: string;
  sku: string;
  barcode: string;
  categoryId: string | null;
  unit: Unit;
  price: number;
  cost: number;
  taxRateBps: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProductInput {
  name: string;
  sku?: string;
  barcode?: string;
  categoryId?: string | null;
  unit?: Unit;
  price: number;
  cost?: number;
  taxRateBps?: number;
  active?: boolean;
}

/** A product as a register sees it: the store's price and stock. */
export interface CatalogItem extends Product {
  /** Price charged in this store (store override, else product price). */
  storePrice: number;
  stock: number;
}

export interface InventoryItem {
  product: Product;
  quantity: number;
  reorderLevel: number;
  priceOverride: number | null;
  updatedAt: string | null;
}

export interface StockMovement {
  id: string;
  productId: string;
  change: number;
  reason: AdjustmentReason | "sale" | "refund" | "online_order";
  note: string;
  saleId: string | null;
  userId: string;
  createdAt: string;
}

export interface SaleLineInput {
  productId: string;
  quantity: number;
  /** Discount on this line, minor units. */
  discount?: number;
}

export interface PaymentInput {
  method: PaymentMethod;
  amount: number;
  reference?: string;
}

export interface SaleInput {
  /**
   * Made by the client (crypto.randomUUID() on web/Electron, expo-crypto on Hermes). Sending the same id again returns
   * the first sale (HTTP 200 instead of 201), so failed sends can be retried safely.
   */
  id: string;
  lines: SaleLineInput[];
  /** Must cover `total`. Only cash may be overpaid: the server works out `change` (cash tendered − amount due). */
  payments: PaymentInput[];
  customerName?: string;
  customerPhone?: string;
  note?: string;
  /** When the sale happened at the till (for sales queued offline). Defaults to now. */
  occurredAt?: string;
}

export interface SaleLine {
  id: string;
  productId: string;
  name: string;
  sku: string;
  barcode: string;
  unit: Unit;
  quantity: number;
  unitPrice: number;
  discount: number;
  taxRateBps: number;
  tax: number;
  total: number;
  refundedQuantity: number;
}

export interface Payment {
  method: PaymentMethod;
  amount: number;
  reference: string;
}

export interface Refund {
  id: string;
  saleId: string;
  amount: number;
  tax: number;
  method: PaymentMethod;
  reason: string;
  lines: { lineId: string; quantity: number; amount: number }[];
  userId: string;
  createdAt: string;
}

export interface Sale {
  id: string;
  storeId: string;
  number: number;
  /** Store code + number, e.g. "MAIN-000123". */
  receiptNo: string;
  status: "completed" | "refunded" | "partially_refunded";
  occurredAt: string;
  createdAt: string;
  cashierId: string;
  cashierName: string;
  customerName: string;
  customerPhone: string;
  note: string;
  lines: SaleLine[];
  /** Sum of line amounts before discounts. */
  subtotal: number;
  discount: number;
  tax: number;
  /** Amount due. */
  total: number;
  paid: number;
  change: number;
  payments: Payment[];
  refunded: number;
  refunds: Refund[];
}

export interface RefundInput {
  id: string;
  lines: { lineId: string; quantity: number }[];
  method: PaymentMethod;
  reason?: string;
  /** Put the items back in stock (default true). */
  restock?: boolean;
}

export interface DailyReport {
  date: string; // YYYY-MM-DD in the store's timezone
  salesCount: number;
  itemsSold: number;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  refunds: number;
  net: number;
  byMethod: Record<PaymentMethod, number>;
  topProducts: { productId: string; name: string; quantity: number; total: number }[];
}

export interface Member {
  userId: string;
  email: string;
  name: string;
  role: BusinessRole | StoreRole;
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
  limit?: "stores" | "active_products";
  max?: number;
}

// Online orders (optional module: Swiggy, Zomato, ... through a provider such as UrbanPiper) -------------------

export type ChannelProvider = "urbanpiper" | "sandbox";
export type ChannelPlatform = "swiggy" | "zomato";

/** GET /channels/providers — what this server can connect to (404 when the module is off). */
export interface ChannelProviders {
  providers: ChannelProvider[];
  platforms: ChannelPlatform[];
}

export interface ChannelConnection {
  id: string;
  storeId: string;
  provider: ChannelProvider;
  platforms: ChannelPlatform[];
  /** The store's ID at the provider (UrbanPiper location ref ID). */
  locationRef: string;
  enabled: boolean;
  /** Credential keys the provider needs, e.g. ["username", "apiKey"]. Values are never returned. */
  credentialFields: string[];
  hasCredentials: boolean;
  /** Paste this into the provider's webhook settings. It ends in "<token>" except right after connecting. */
  webhookUrl: string;
  /** Only in the answer that created or rotated it. */
  webhookToken?: string;
  pendingJobs: number;
  failedJobs: number;
  lastError: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelConnectionInput {
  platforms: ChannelPlatform[];
  locationRef?: string;
  enabled?: boolean;
  /** Omit to keep the saved credentials. */
  credentials?: Record<string, string>;
  rotateWebhookToken?: boolean;
}

export interface ChannelJob {
  id: number;
  kind: "menu" | "stock" | "store_status" | "order_status";
  attempts: number;
  status: "pending" | "done" | "failed";
  lastError: string;
  runAfter: string;
  doneAt: string | null;
  createdAt: string;
}

export interface ChannelItem {
  productId: string;
  name: string;
  sku: string;
  category: string;
  /** Store price, minor units. */
  price: number;
  active: boolean;
  quantity: number;
  /** On the online menu. */
  listed: boolean;
  /** Manual switch: false = sold out online. */
  available: boolean;
  /** Also sold out online when store stock is 0 or less. */
  syncStock: boolean;
  /** What customers see now. */
  inStock: boolean;
}

export type OnlineOrderStatus = "placed" | "accepted" | "ready" | "dispatched" | "completed" | "cancelled";

export interface OnlineOrderLine {
  /** null: not one of our products. */
  productId: string | null;
  name: string;
  quantity: number;
  unitPrice: number;
  total: number;
  /** Options and add-ons. */
  note: string;
}

export interface OnlineOrder {
  id: string;
  storeId: string;
  provider: ChannelProvider;
  platform: string;
  externalId: string;
  /** The platform's own order ID (riders and customers quote it). */
  platformOrderId: string;
  status: OnlineOrderStatus;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  instructions: string;
  paymentMethod: string;
  subtotal: number;
  discount: number;
  tax: number;
  charges: number;
  total: number;
  rider: { status: string; name: string; phone: string };
  cancelReason: string;
  /** Accepting deducts stock; cancelling returns it. */
  stockDeducted: boolean;
  placedAt: string;
  createdAt: string;
  updatedAt: string;
  lines: OnlineOrderLine[];
}
