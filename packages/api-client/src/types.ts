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
/**
 * "account" puts the amount on the customer's credit (khata); it needs a customer with a credit limit.
 * "points" pays with the customer's loyalty points (whole points); "voucher" with a gift voucher or store credit code.
 */
export type PaymentMethod = "cash" | "card" | "upi" | "other" | "account" | GrowthPaymentMethod;
/** The methods the growth helpers add (kept as a name; part of PaymentMethod). */
export type GrowthPaymentMethod = "points" | "voucher";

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
  /** ISO 3166-1 alpha-2, e.g. "IN". Picks the starting tax rates and what the tax ID is called. */
  country: string;
  /** Registered name on invoices, if different from name. */
  legalName: string;
  /** GSTIN, VAT number, EIN… */
  taxId: string;
  /** What the country calls the tax ID ("GSTIN", "VAT No"). */
  taxIdLabel: string;
  /** State/province code used for place of supply (India: GST state code, "32" = Kerala). */
  region: string;
  address: string;
  /** Food business licence printed on food bills (FSSAI number in India). */
  foodLicence: string;
  /** Round bill totals to this many minor units (100 = whole rupee); 0 = no rounding. */
  roundTo: number;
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
  /** This location's own registration (one GSTIN per state), region and food licence; "" = the business's. */
  region: string;
  taxId: string;
  foodLicence: string;
  /** Tills here must open a shift before taking money. */
  requireShift: boolean;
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
  /** For some "invalid" answers, a money amount in minor units the client needs. */
  amount?: number;
}

// ---- Shared commerce: tax, customers, shifts, approvals, audit, reports ----

export interface TaxComponent {
  name: string; // "CGST", "VAT"
  rateBps: number;
}

/** A tax rate: components inside the seller's region; interComponents when the buyer is in another one (IGST). */
export interface TaxRate {
  id: string;
  name: string;
  components: TaxComponent[];
  interComponents: TaxComponent[] | null;
  archived: boolean;
}

export interface TaxAmount extends TaxComponent {
  amount: number;
}

export interface TaxPreset {
  country: string;
  taxIdLabel: string;
  pricesIncludeTax: boolean;
  rates: Omit<TaxRate, "id" | "archived">[];
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  email: string;
  /** Their GSTIN/VAT number: their invoices are B2B. */
  taxId: string;
  /** Their state, for place of supply. */
  region: string;
  address: string;
  notes: string;
  /** 0 = no credit account. */
  creditLimit: number;
  /** What they owe (> 0). */
  balance: number;
  /** Loyalty points. */
  points: number;
  /** Agreed to bills and reminders by WhatsApp/SMS. */
  messageOptIn: boolean;
  /** Agreed to offers (campaigns); turning it off is the customer's opt-out. */
  marketingOptIn: boolean;
  /** YYYY-MM-DD, for birthday offers. */
  birthday: string | null;
  archived: boolean;
  createdAt: string;
}

export type CustomerInput = Omit<
  Customer,
  "id" | "balance" | "points" | "messageOptIn" | "marketingOptIn" | "birthday" | "createdAt" | "archived"
> & {
  archived?: boolean;
  messageOptIn?: boolean;
  /** Left out: unchanged. */
  marketingOptIn?: boolean;
  /** Left out: unchanged; "" clears it. */
  birthday?: string;
};

export interface LedgerEntry {
  id: number;
  storeId: string | null;
  kind: "charge" | "payment" | "refund" | "adjustment";
  /** > 0 added to what they owe. */
  amount: number;
  balance: number;
  method: string;
  refModule: string;
  refId: string;
  refNo: string;
  note: string;
  createdBy: string | null;
  createdAt: string;
}

export interface Shift {
  id: string;
  storeId: string;
  register: string;
  openedBy: string;
  openedByName: string;
  openedAt: string;
  openingFloat: number;
  closedBy: string | null;
  closedAt: string | null;
  countedCash: number | null;
  expectedCash: number | null;
  note: string;
}

/** X report while open, Z report once closed. */
export interface ShiftReport extends Shift {
  sales: number;
  refunds: number;
  dues: number;
  /** Gift vouchers sold. */
  vouchers: number;
  payIns: number;
  payOuts: number;
  byMethod: { method: string; amount: number; count: number }[];
  cashExpected: number;
  /** counted − expected, once closed. */
  difference: number | null;
  movements: { kind: "pay_in" | "pay_out"; amount: number; note: string; createdAt: string }[];
}

export interface AuditRecord {
  id: number;
  storeId: string | null;
  userId: string | null;
  userName: string;
  approvedBy: string | null;
  approverName: string;
  action: string;
  refModule: string;
  refId: string;
  amount: number;
  detail: string;
  createdAt: string;
}

export interface ReportBucket {
  key: string;
  name?: string;
  count: number;
  qtyMilli?: number;
  taxable: number;
  tax: number;
  total: number;
  cost?: number;
}

export interface SalesReport {
  currency: string;
  from: string;
  to: string;
  invoices: number;
  creditNotes: number;
  gross: number;
  returns: number;
  net: number;
  taxable: number;
  tax: number;
  discount: number;
  charges: number;
  roundOff: number;
  cost: number;
  averageBill: number;
  byDay: ReportBucket[];
  byHour: ReportBucket[];
  byStore: ReportBucket[];
  byModule: ReportBucket[];
  byChannel: ReportBucket[];
  byStaff: ReportBucket[];
  byPayment: ReportBucket[];
  byCategory: ReportBucket[];
  topItems: ReportBucket[];
}

/** One location in the head-office comparison. */
export interface OutletReportRow {
  storeId: string;
  name: string;
  code: string;
  invoices: number;
  creditNotes: number;
  gross: number;
  returns: number;
  net: number;
  /** Net of credit notes. */
  taxable: number;
  tax: number;
  discount: number;
  cost: number;
  /** taxable − cost (cost is 0 when unknown). */
  margin: number;
  averageBill: number;
  /** Share of the business's net sales, basis points. */
  shareBps: number;
}

export interface OutletReport {
  currency: string;
  from: string;
  to: string;
  /** Every location, busiest first (those with no sales too). */
  outlets: OutletReportRow[];
  total: OutletReportRow;
}

export interface TaxRow {
  key: string;
  unit?: string;
  qtyMilli?: number;
  taxable: number;
  tax: number;
  total: number;
  components: TaxAmount[];
}

export interface ReportDocument {
  module: string;
  kind: "invoice" | "credit_note";
  id: string;
  storeId: string;
  no: string;
  date: string;
  channel: string;
  customerName: string;
  customerTaxId: string;
  placeOfSupply: string;
  total: number;
}

export interface TaxReport {
  currency: string;
  taxable: number;
  tax: number;
  byRate: TaxRow[];
  /** HSN/SAC summary. */
  byTaxCode: TaxRow[];
  byComponent: TaxAmount[];
  b2b: ReportDocument[];
  b2cInterRegion: TaxRow[];
  creditNotes: number;
}

/** from/to: dates (YYYY-MM-DD, local to the store; to is inclusive) or RFC 3339 times. */
export type ReportRange = {
  from?: string;
  to?: string;
  storeId?: string;
};

/** Shared by every module. balance > 0 is what the business owes them. */
export interface Supplier {
  id: string;
  name: string;
  phone: string;
  email: string;
  taxId: string;
  region: string;
  address: string;
  notes: string;
  balance: number;
  archived: boolean;
  createdAt: string;
}

export type SupplierInput = Omit<Supplier, "id" | "balance" | "createdAt" | "archived"> & { archived?: boolean };

// ---- Growth: loyalty, vouchers, messages, e-invoices, accounting export, payments ----

/** One point per spendPerPoint minor units spent; a point pays pointValue minor units. */
export interface LoyaltySettings {
  enabled: boolean;
  spendPerPoint: number;
  pointValue: number;
  /** Fewest points used at once. */
  minRedeem: number;
  /** 0 = points never expire. */
  expiryDays: number;
}

export interface MessagingSettings {
  enabled: boolean;
  channel: "whatsapp" | "sms";
  /** Send the bill to opted-in customers after every sale. */
  autoReceipt: boolean;
}

export interface EInvoiceSettings {
  enabled: boolean;
  /** India: the GST Suvidha Provider ("sandbox" in development). */
  provider: string;
  /** The business's API user at the provider. */
  userName: string;
  ewayBill: boolean;
}

/** Ledger names by role (sales, cash, upi, tax:CGST…); missing roles use the defaults. */
export interface AccountingSettings {
  company: string;
  ledgers: Record<string, string>;
}

/** A card machine: one provider's device, at one store ("" = any) and picked per counter at the till. */
export interface CardTerminal {
  /** Ours; empty on a new one (the server makes one). */
  id: string;
  name: string;
  provider: string;
  storeId: string;
  /** The provider's device fields (Pine Labs storeId and clientId, Razorpay POS deviceId). */
  device: Record<string, string>;
}

/** What a terminal provider asks for: account fields once per business (sealed), device fields per terminal. */
export interface TerminalField {
  name: string;
  label: string;
  secret: boolean;
  device: boolean;
}

export interface PaymentSettings {
  /** UPI ID for dynamic QR codes, e.g. kochimart@okaxis. */
  upiVpa: string;
  upiPayee: string;
  /**
   * Who says a UPI QR payment arrived: "" = the cashier (QR from upiVpa), else a provider from
   * available.upiProviders, which makes the QR code and confirms the payment itself.
   */
  upiProvider: string;
  terminals: CardTerminal[];
  /**
   * Write only: the business's account at a provider, field → value. A blank field keeps the saved value; null
   * removes the account. Never sent back.
   */
  credentials?: Record<string, Record<string, string> | null>;
  /** Read only: providers with a saved account. */
  connected: string[];
}

export interface GrowthSettings {
  loyalty: LoyaltySettings;
  messaging: MessagingSettings;
  einvoice: EInvoiceSettings;
  accounting: AccountingSettings;
  payments: PaymentSettings;
  /** What this server offers. */
  available: {
    channels: string[];
    einvoiceProviders: string[];
    terminals: string[];
    terminalFields: Record<string, TerminalField[]>;
    /** UPI QR providers that confirm payments themselves, and the account fields each asks for. */
    upiProviders: string[];
    upiProviderFields: Record<string, TerminalField[]>;
    ledgerRoles: string[];
    /** "in_irn" (India), "sa_zatca" (Saudi Arabia) or "" when the country has no built-in scheme. */
    einvoiceKind: string;
  };
}

export type GrowthSection = "loyalty" | "messaging" | "einvoice" | "accounting" | "payments";

export interface PointsRecord {
  id: number;
  storeId: string | null;
  kind: "earn" | "redeem" | "reverse" | "adjust" | "expire";
  points: number;
  balance: number;
  amount: number;
  expiresAt: string | null;
  refModule: string;
  refId: string;
  refNo: string;
  note: string;
  createdAt: string;
}

export interface Voucher {
  id: string;
  code: string;
  kind: "gift" | "store_credit";
  customerId: string | null;
  customerName: string;
  initial: number;
  balance: number;
  /** Paid for (vs given away). */
  sold: boolean;
  expiresAt: string | null;
  voided: boolean;
  storeId: string | null;
  refModule: string;
  refId: string;
  note: string;
  createdAt: string;
}

export interface IssueVoucherInput {
  storeId: string;
  amount: number;
  /** true: paid now by method; false: given away (needs a manager or approvalPin). */
  sold: boolean;
  method?: string;
  customerId?: string;
  /** A pre-printed card's code; generated when empty. */
  code?: string;
  validDays?: number;
  note?: string;
  approvalPin?: string;
}

export interface MessageTemplate {
  key: "receipt" | "dues_reminder";
  channel: "whatsapp" | "sms";
  /** Text with {{placeholders}}: name, store, business, no, total, link, balance. */
  body: string;
  /** Approved WhatsApp template name; its parameters follow the placeholders in order. */
  providerTemplate: string;
  language: string;
  custom: boolean;
}

export interface MessageRecord {
  id: number;
  storeId: string | null;
  customerId: string | null;
  channel: string;
  provider: string;
  recipient: string;
  template: string;
  body: string;
  status: "sent" | "failed" | "skipped";
  error: string;
  providerId: string;
  refModule: string;
  refId: string;
  createdAt: string;
}

/** Which opted-in customers an offer goes to; every filter that is set must match. */
export interface CampaignSegment {
  /** No bill in the last N days. */
  inactiveDays?: number;
  /** Spent at least this (minor units, net of returns) in the last sinceDays. */
  minSpend?: number;
  minVisits?: number;
  /** Window for minSpend / minVisits (default 365). */
  sinceDays?: number;
  birthdayMonth?: boolean;
  /** 1 = has points. */
  minPoints?: number;
  /** Leave out customers who owe money. */
  excludeDues?: boolean;
}

export interface CampaignInput {
  /** A UUID made by the app: sending twice makes one campaign. */
  clientId: string;
  name: string;
  /** Placeholders: {{name}}, {{points}}, {{voucher}}, {{amount}}, {{business}}. */
  body: string;
  providerTemplate?: string;
  language?: string;
  segment: CampaignSegment;
  /** > 0: a gift voucher of this value (minor units) for each recipient. */
  voucherAmount?: number;
  /** The voucher's validity, 0 = no expiry. */
  voucherDays?: number;
}

export interface Campaign {
  id: string;
  clientId: string;
  name: string;
  body: string;
  providerTemplate: string;
  language: string;
  segment: CampaignSegment;
  voucherAmount: number;
  voucherDays: number;
  status: "sending" | "done" | "cancelled";
  recipients: number;
  sent: number;
  failed: number;
  skipped: number;
  createdBy: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface CampaignRecipient {
  customerId: string;
  name: string;
  status: "pending" | "sending" | "sent" | "failed" | "skipped" | "cancelled";
  voucherCode: string;
  error: string;
  updatedAt: string;
}

export interface CampaignDetail extends Campaign {
  /** The first 500. */
  recipientList: CampaignRecipient[];
}

export interface CampaignPreview {
  count: number;
  channel: string;
  /** false: messages are off, nothing would be sent. */
  messagingOn: boolean;
  samples: { customerId: string; name: string; body: string }[];
}

/** Something on the dashboard that needs attention. */
export interface DashboardAlert {
  module: "core" | ModuleId | (string & {});
  /** Stable key, e.g. low_stock, near_expiry, dues_over_limit, cash_variance. */
  kind: string;
  severity: "critical" | "warning" | "info";
  /** "" = the whole business. */
  storeId: string;
  storeName: string;
  title: string;
  detail: string;
  count: number;
  /** The screen with the rows: "retail.inventory", "retail.batches", "retail.transfers", "restaurant.stock",
   * "restaurant.indents", "restaurant.kitchen_transfers", "core.customers", "core.shifts", "core.audit". */
  target: string;
}

export interface EInvoice {
  id: number;
  storeId: string | null;
  module: string;
  documentId: string;
  documentNo: string;
  kind: "in_irn" | "sa_zatca" | (string & {});
  provider: string;
  status: "generated" | "cancelled" | "failed";
  irn: string;
  ackNo: string;
  ackDate: string | null;
  /** Print this as a QR code on the invoice. */
  signedQr: string;
  ewayBillNo: string;
  ewayBillDate: string | null;
  ewayValidUntil: string | null;
  error: string;
  createdAt: string;
}

export interface PaymentIntent {
  id: string;
  storeId: string;
  method: "upi" | "card";
  provider: string;
  amount: number;
  currency: string;
  status: "pending" | "succeeded" | "failed" | "cancelled";
  refModule: string;
  refId: string;
  refNo: string;
  /** upi://pay… — show it as a QR code (qrSvg / qrMatrix). Empty for a provider's QR code (see qrImage). */
  link: string;
  /** A provider's QR code as a picture (data: URI): show it as it is. Sent only by startPayment, not by later reads. */
  qrImage: string;
  /** The provider reports the result (cards, a UPI provider's QR): poll `payment`; the cashier can't confirm it. */
  providerConfirmed: boolean;
  providerRef: string;
  /** Card: the terminal's ID in the payments settings. */
  terminal: string;
  error: string;
  usedBy: string;
  createdAt: string;
}
