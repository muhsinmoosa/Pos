import type { ClientOptions, Requester } from "./http";
import { makeRequester, qs } from "./http";
import { RestaurantClient } from "./restaurant";
import { RetailClient } from "./retail";
import type {
  DashboardAlert,
  AuditRecord,
  Campaign,
  CampaignDetail,
  CampaignInput,
  CampaignPreview,
  EInvoice,
  GrowthSection,
  GrowthSettings,
  IssueVoucherInput,
  MessageRecord,
  MessageTemplate,
  PaymentIntent,
  PointsRecord,
  Voucher,
  AuthConfig,
  Business,
  Customer,
  CustomerInput,
  LedgerEntry,
  ReportRange,
  SalesReport,
  OutletReport,
  Shift,
  ShiftReport,
  Supplier,
  SupplierInput,
  TaxComponent,
  TaxPreset,
  TaxRate,
  TaxReport,
  Me,
  Member,
  ModuleId,
  ModuleInfo,
  Page,
  Plan,
  PlanInfo,
  StoreRole,
  Store,
} from "./types";

/**
 * The POS API. Core calls (account, businesses, locations, staff, plans, modules) are on the client itself; each
 * module's calls are on its own sub-client: `client.retail.createSale(…)`, `client.restaurant.sendKOT(…)`.
 */
export class PosClient {
  readonly request: Requester;
  readonly retail: RetailClient;
  readonly restaurant: RestaurantClient;

  constructor(opts: ClientOptions) {
    this.request = makeRequester(opts);
    this.retail = new RetailClient(this.request);
    this.restaurant = new RestaurantClient(this.request);
  }

  // Public
  authConfig = () => this.request<AuthConfig>("GET", "/public/auth-config");
  plans = () => this.request<PlanInfo[]>("GET", "/public/plans");
  /** The core (first, id "core") and every module the server offers, with their roles and limits. */
  modules = () => this.request<ModuleInfo[]>("GET", "/public/modules");

  // Me
  me = () => this.request<Me>("GET", "/me");

  // Businesses
  createBusiness = (b: {
    name: string;
    /** Default ["retail"]. A restaurant: ["restaurant"]; with a packaged-goods counter: ["restaurant", "retail"]. */
    modules?: ModuleId[];
    currency?: string;
    pricesIncludeTax?: boolean;
    storeName?: string;
    timezone?: string;
    /** ISO country code: starts the business with that country's tax rates (IN: GST 0/5/18/40%). */
    country?: string;
  }) => this.request<Business>("POST", "/businesses", b);
  business = (bid: string) => this.request<Business>("GET", `/businesses/${bid}`);
  /** Replaces the editable fields: send them all (start from the Business you have). */
  updateBusiness = (
    bid: string,
    b: Pick<
      Business,
      | "name"
      | "pricesIncludeTax"
      | "receiptFooter"
      | "country"
      | "legalName"
      | "taxId"
      | "taxIdLabel"
      | "region"
      | "address"
      | "foodLicence"
      | "roundTo"
    >,
  ) => this.request<Business>("PUT", `/businesses/${bid}`, b);
  /** Owners/admins. Turning a module off keeps its data; a business keeps at least one module. */
  enableModule = (bid: string, module: ModuleId) =>
    this.request<Business>("PUT", `/businesses/${bid}/modules/${module}`);
  disableModule = (bid: string, module: ModuleId) =>
    this.request<Business>("DELETE", `/businesses/${bid}/modules/${module}`);

  // Locations (stores / properties). Free plan: 1 ("stores").
  stores = (bid: string) => this.request<Store[]>("GET", `/businesses/${bid}/stores`);
  createStore = (bid: string, s: Partial<StoreInput>) => this.request<Store>("POST", `/businesses/${bid}/stores`, s);
  store = (sid: string) => this.request<Store>("GET", `/stores/${sid}`);
  updateStore = (sid: string, s: StoreInput) => this.request<Store>("PUT", `/stores/${sid}`, s);

  // Staff
  businessMembers = (bid: string) => this.request<Member[]>("GET", `/businesses/${bid}/members`);
  addBusinessMember = (bid: string, email: string, role: "admin") =>
    this.request<Member>("POST", `/businesses/${bid}/members`, { email, role });
  removeBusinessMember = (bid: string, uid: string) =>
    this.request<void>("DELETE", `/businesses/${bid}/members/${uid}`);
  storeMembers = (sid: string) => this.request<Member[]>("GET", `/stores/${sid}/members`);
  /** Adds a role (people can hold several). Module roles need that module on; "manager" needs an owner/admin. */
  addStoreMember = (sid: string, email: string, role: StoreRole) =>
    this.request<Member>("POST", `/stores/${sid}/members`, { email, role });
  /** Without role the person leaves the store; with it, only that role goes. */
  removeStoreMember = (sid: string, uid: string, role?: StoreRole) =>
    this.request<void>("DELETE", `/stores/${sid}/members/${uid}${qs({ role })}`);

  // Platform (operators of the hosted service)
  platformBusinesses = (q?: { q?: string; limit?: number; offset?: number }) =>
    this.request<Page<Business>>("GET", `/platform/businesses${qs(q)}`);
  setPlan = (bid: string, plan: Plan) => this.request<Business>("PUT", `/platform/businesses/${bid}/plan`, { plan });

  // Tax rates (business-wide; items point at one)
  taxPresets = () => this.request<TaxPreset[]>("GET", "/public/tax-presets");
  taxRates = (bid: string) => this.request<TaxRate[]>("GET", `/businesses/${bid}/tax-rates`);
  createTaxRate = (bid: string, r: TaxRateInput) => this.request<TaxRate>("POST", `/businesses/${bid}/tax-rates`, r);
  updateTaxRate = (bid: string, rid: string, r: TaxRateInput & { archived: boolean }) =>
    this.request<TaxRate>("PUT", `/businesses/${bid}/tax-rates/${rid}`, r);
  /** Adds a country's ready-made rates (skips names already there) and sets the tax ID's name. */
  applyTaxPreset = (bid: string, country: string) =>
    this.request<TaxRate[]>("POST", `/businesses/${bid}/tax-rates/preset`, { country });

  // Customers (shared by every module and location). Staff add them; owners/admins give credit.
  customers = (bid: string, q?: { q?: string; due?: boolean; limit?: number; offset?: number }) =>
    this.request<Page<Customer>>("GET", `/businesses/${bid}/customers${qs(q)}`);
  customer = (bid: string, cid: string) => this.request<Customer>("GET", `/businesses/${bid}/customers/${cid}`);
  createCustomer = (bid: string, c: Partial<CustomerInput> & { name: string }) =>
    this.request<Customer>("POST", `/businesses/${bid}/customers`, c);
  updateCustomer = (bid: string, cid: string, c: CustomerInput) =>
    this.request<Customer>("PUT", `/businesses/${bid}/customers/${cid}`, c);
  customerLedger = (bid: string, cid: string, q?: { limit?: number; offset?: number }) =>
    this.request<LedgerEntry[]>("GET", `/businesses/${bid}/customers/${cid}/ledger${qs(q)}`);
  /** A customer pays off their account at a store; cash goes into the caller's open shift. */
  payDues = (bid: string, cid: string, p: { storeId: string; amount: number; method: string; note?: string }) =>
    this.request<Customer>("POST", `/businesses/${bid}/customers/${cid}/payments`, p);
  /** Owners/admins: opening balances, write-offs (audited). amount > 0 adds to what they owe. */
  adjustCustomerBalance = (bid: string, cid: string, amount: number, note: string) =>
    this.request<Customer>("POST", `/businesses/${bid}/customers/${cid}/adjustments`, { amount, note });

  // Suppliers (shared by every module). Owners/admins and anyone who may purchase at a store.
  suppliers = (bid: string, q?: { q?: string; limit?: number; offset?: number }) =>
    this.request<Page<Supplier>>("GET", `/businesses/${bid}/suppliers${qs(q)}`);
  supplier = (bid: string, spid: string) => this.request<Supplier>("GET", `/businesses/${bid}/suppliers/${spid}`);
  createSupplier = (bid: string, s: Partial<SupplierInput> & { name: string }) =>
    this.request<Supplier>("POST", `/businesses/${bid}/suppliers`, s);
  updateSupplier = (bid: string, spid: string, s: SupplierInput) =>
    this.request<Supplier>("PUT", `/businesses/${bid}/suppliers/${spid}`, s);
  supplierLedger = (bid: string, spid: string, q?: { limit?: number; offset?: number }) =>
    this.request<LedgerEntry[]>("GET", `/businesses/${bid}/suppliers/${spid}/ledger${qs(q)}`);
  /** With storeId: paid at that store (cash leaves the caller's shift); without: paid by the business. */
  paySupplier = (bid: string, spid: string, p: { storeId?: string; amount: number; method: string; refNo?: string; note?: string }) =>
    this.request<Supplier>("POST", `/businesses/${bid}/suppliers/${spid}/payments`, p);

  // Shifts (cash sessions at a till)
  shifts = (sid: string, q?: { limit?: number; offset?: number }) =>
    this.request<Shift[]>("GET", `/stores/${sid}/shifts${qs(q)}`);
  /** The caller's open shift here with its running (X) report, or null. */
  currentShift = (sid: string) => this.request<ShiftReport | null>("GET", `/stores/${sid}/shifts/current`);
  openShift = (sid: string, s: { register?: string; openingFloat: number }) =>
    this.request<Shift>("POST", `/stores/${sid}/shifts`, s);
  shiftReport = (sid: string, shid: string) => this.request<ShiftReport>("GET", `/stores/${sid}/shifts/${shid}`);
  /** pay_out needs a manager (or their approvalPin). */
  moveCash = (sid: string, shid: string, m: { kind: "pay_in" | "pay_out"; amount: number; note: string; approvalPin?: string }) =>
    this.request<ShiftReport>("POST", `/stores/${sid}/shifts/${shid}/cash`, m);
  closeShift = (sid: string, shid: string, c: { countedCash: number; note?: string }) =>
    this.request<ShiftReport>("POST", `/stores/${sid}/shifts/${shid}/close`, c);

  // Approval PIN (a manager types it on someone else's till) and the audit log
  hasPin = (bid: string) => this.request<{ hasPin: boolean }>("GET", `/businesses/${bid}/pin`);
  setPin = (bid: string, pin: string) => this.request<void>("PUT", `/businesses/${bid}/pin`, { pin });
  auditLog = (
    bid: string,
    q?: { storeId?: string; action?: string; from?: string; to?: string; limit?: number; offset?: number },
  ) => this.request<AuditRecord[]>("GET", `/businesses/${bid}/audit${qs(q)}`);

  // Reports across modules and locations
  salesReport = (bid: string, r?: ReportRange) =>
    this.request<SalesReport>("GET", `/businesses/${bid}/reports/sales${qs(r)}`);
  /** Head office: every location side by side (business-wide reports permission; storeId is ignored). */
  outletReport = (bid: string, r?: ReportRange) =>
    this.request<OutletReport>("GET", `/businesses/${bid}/reports/outlets${qs(r)}`);
  taxReport = (bid: string, r?: ReportRange) => this.request<TaxReport>("GET", `/businesses/${bid}/reports/tax${qs(r)}`);
  /** GST portal JSON for one month (from = 1st, to = last day). */
  gstr1 = (bid: string, r: ReportRange) => this.request<unknown>("GET", `/businesses/${bid}/reports/gstr1${qs(r)}`);
  /** Path (relative to the API URL) of the invoice-line CSV; fetch it with the auth header. */
  documentsCsvPath = (bid: string, r?: ReportRange) => `/businesses/${bid}/reports/documents.csv${qs(r)}`;
  /** Tally import file (sales, credit notes, dues receipts) for the range; fetch with the auth header. */
  tallyXmlPath = (bid: string, r?: ReportRange) => `/businesses/${bid}/exports/tally.xml${qs(r)}`;
  /** Journal CSV (one row per ledger line) for other accounting packages. */
  journalCsvPath = (bid: string, r?: ReportRange) => `/businesses/${bid}/exports/journal.csv${qs(r)}`;

  // Growth settings: loyalty, messages, e-invoices, accounting ledgers, payments. Staff read; owners/admins write.
  growthSettings = (bid: string) => this.request<GrowthSettings>("GET", `/businesses/${bid}/settings`);
  updateGrowthSettings = <S extends GrowthSection>(bid: string, section: S, v: Omit<GrowthSettings[S], never>) =>
    this.request<GrowthSettings>("PUT", `/businesses/${bid}/settings/${section}`, v);

  // Loyalty points
  customerPoints = (bid: string, cid: string, q?: { limit?: number; offset?: number }) =>
    this.request<{ points: number; entries: PointsRecord[] }>("GET", `/businesses/${bid}/customers/${cid}/points${qs(q)}`);
  /** Owners/admins (audited). points > 0 adds. */
  adjustPoints = (bid: string, cid: string, points: number, note: string) =>
    this.request<{ points: number }>("POST", `/businesses/${bid}/customers/${cid}/points/adjustments`, { points, note });

  // Gift vouchers and store credit (pay with method "voucher" + the code)
  vouchers = (bid: string, q?: { q?: string; active?: boolean; limit?: number; offset?: number }) =>
    this.request<Voucher[]>("GET", `/businesses/${bid}/vouchers${qs(q)}`);
  /** Sell (money goes into the shift) or give away (manager / approvalPin, audited). */
  issueVoucher = (bid: string, v: IssueVoucherInput) => this.request<Voucher>("POST", `/businesses/${bid}/vouchers`, v);
  /** Balance check at the till. */
  voucher = (bid: string, code: string) => this.request<Voucher>("GET", `/businesses/${bid}/vouchers/${encodeURIComponent(code)}`);
  voidVoucher = (bid: string, code: string, reason: string) =>
    this.request<Voucher>("POST", `/businesses/${bid}/vouchers/${encodeURIComponent(code)}/void`, { reason });

  // Messages (WhatsApp / SMS)
  messageTemplates = (bid: string) => this.request<MessageTemplate[]>("GET", `/businesses/${bid}/message-templates`);
  /** Empty body = back to the built-in text. */
  saveMessageTemplate = (
    bid: string,
    key: MessageTemplate["key"],
    channel: MessageTemplate["channel"],
    t: { body: string; providerTemplate?: string; language?: string },
  ) => this.request<MessageTemplate>("PUT", `/businesses/${bid}/message-templates/${key}/${channel}`, t);
  messages = (bid: string, q?: { status?: string; limit?: number; offset?: number }) =>
    this.request<MessageRecord[]>("GET", `/businesses/${bid}/messages${qs(q)}`);
  /** The till's "Send bill". requested: the customer asked (no opt-in needed). A failed send is a record, not an error. */
  sendReceipt = (
    sid: string,
    m: { customerId?: string; phone?: string; refModule: string; refId: string; refNo: string; total: number; link?: string; requested?: boolean },
  ) => this.request<MessageRecord>("POST", `/stores/${sid}/messages/receipt`, m);
  sendDuesReminder = (bid: string, cid: string) =>
    this.request<MessageRecord>("POST", `/businesses/${bid}/customers/${cid}/messages/dues`);

  // Offers by WhatsApp/SMS (owners and admins)
  previewCampaign = (bid: string, c: Omit<CampaignInput, "clientId" | "name">) =>
    this.request<CampaignPreview>("POST", `/businesses/${bid}/campaigns/preview`, c);
  /** Queues it; the server sends a few at a time. The same clientId returns the campaign already made. */
  createCampaign = (bid: string, c: CampaignInput) => this.request<Campaign>("POST", `/businesses/${bid}/campaigns`, c);
  campaigns = (bid: string, q?: { limit?: number; offset?: number }) =>
    this.request<Campaign[]>("GET", `/businesses/${bid}/campaigns${qs(q)}`);
  campaign = (bid: string, id: string) => this.request<CampaignDetail>("GET", `/businesses/${bid}/campaigns/${id}`);
  cancelCampaign = (bid: string, id: string) => this.request<Campaign>("POST", `/businesses/${bid}/campaigns/${id}/cancel`);

  // Dashboard alerts (can_view_reports): most severe first.
  alerts = (bid: string, q?: { storeId?: string }) => this.request<DashboardAlert[]>("GET", `/businesses/${bid}/alerts${qs(q)}`);

  // E-invoices (India IRN, Saudi ZATCA QR)
  /** Generate (or get) the e-invoice of a module document. date (YYYY-MM-DD) helps find it. */
  createEInvoice = (sid: string, e: { module: string; documentId: string; date?: string }) =>
    this.request<EInvoice>("POST", `/stores/${sid}/einvoices`, e);
  einvoices = (bid: string, q?: { module?: string; documentId?: string; status?: string; limit?: number; offset?: number }) =>
    this.request<EInvoice[]>("GET", `/businesses/${bid}/einvoices${qs(q)}`);
  cancelEInvoice = (bid: string, id: number, reason: string) =>
    this.request<EInvoice>("POST", `/businesses/${bid}/einvoices/${id}/cancel`, { reason });
  ewayBill = (
    bid: string,
    id: number,
    e: { distanceKm: number; transportMode?: "road" | "rail" | "air" | "ship"; transporterId?: string; vehicleNo?: string },
  ) => this.request<EInvoice>("POST", `/businesses/${bid}/einvoices/${id}/eway-bill`, e);

  // Payments by dynamic UPI QR or card terminal. Pass the succeeded intent's id with the module payment (intentId).
  /** Card: `terminal` is the counter's terminal ID; it may be left out when the store has only one. */
  startPayment = (
    sid: string,
    p: { method: "upi" | "card"; amount: number; refModule?: string; refId?: string; refNo?: string; terminal?: string },
  ) =>
    this.request<PaymentIntent>("POST", `/stores/${sid}/payments`, p);
  /** Poll while pending (asks the card terminal). */
  payment = (sid: string, pid: string) => this.request<PaymentIntent>("GET", `/stores/${sid}/payments/${pid}`);
  /** UPI: the cashier saw the money arrive (audited). Refused (422) when a provider confirms the payment. */
  confirmPayment = (sid: string, pid: string) => this.request<PaymentIntent>("POST", `/stores/${sid}/payments/${pid}/confirm`);
  cancelPayment = (sid: string, pid: string) => this.request<PaymentIntent>("POST", `/stores/${sid}/payments/${pid}/cancel`);
}

export type StoreInput = Pick<
  Store,
  "name" | "code" | "address" | "phone" | "timezone" | "region" | "taxId" | "foodLicence" | "requireShift"
>;

export interface TaxRateInput {
  name: string;
  components: TaxComponent[];
  interComponents?: TaxComponent[] | null;
}
