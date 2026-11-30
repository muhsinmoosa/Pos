import type {
  AdjustmentReason,
  ApiErrorBody,
  AuthConfig,
  Business,
  CatalogItem,
  Category,
  ChannelConnection,
  ChannelConnectionInput,
  ChannelItem,
  ChannelJob,
  ChannelProvider,
  ChannelProviders,
  DailyReport,
  InventoryItem,
  Me,
  Member,
  OnlineOrder,
  OnlineOrderStatus,
  Page,
  Plan,
  PlanInfo,
  Product,
  ProductInput,
  Refund,
  RefundInput,
  Sale,
  SaleInput,
  StockMovement,
  Store,
} from "./types";

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: ApiErrorBody,
  ) {
    super(body.message || body.error);
    this.name = "ApiError";
  }
  get isPlanLimit() {
    return this.body.error === "plan_limit";
  }
  get isUnauthorized() {
    return this.status === 401;
  }
}

export interface ClientOptions {
  baseUrl: string;
  /** Returns the current OAuth access token (Hydra), or null when signed out. */
  getAccessToken: () => Promise<string | null> | string | null;
  /** Called on 401 so the app can refresh the token or send the user to sign in. Return true to retry once. */
  onUnauthorized?: () => Promise<boolean>;
  fetch?: typeof fetch;
  /** Abort a request after this long (default 15 s), so a bad connection can't hang the till. */
  timeoutMs?: number;
}

type Query = Record<string, string | number | boolean | undefined | null>;

function qs(q?: Query): string {
  if (!q) return "";
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

export class PosClient {
  private f: typeof fetch;
  constructor(private opts: ClientOptions) {
    this.f = opts.fetch ?? fetch.bind(globalThis);
  }

  async request<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    const token = await this.opts.getAccessToken();
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 15000);
    let res: Response;
    try {
      res = await this.f(this.opts.baseUrl.replace(/\/$/, "") + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401 && !retried && this.opts.onUnauthorized && (await this.opts.onUnauthorized())) {
      return this.request<T>(method, path, body, true);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      // Not JSON (e.g. a proxy's HTML 502 page): keep the status.
      throw new ApiError(res.status, { error: "internal", message: `HTTP ${res.status}` });
    }
    if (!res.ok) {
      const b = data as ApiErrorBody | undefined;
      throw new ApiError(res.status, b && typeof b.error === "string" ? b : { error: "internal" });
    }
    return data as T;
  }

  // Public
  authConfig = () => this.request<AuthConfig>("GET", "/public/auth-config");
  plans = () => this.request<PlanInfo[]>("GET", "/public/plans");

  // Me
  me = () => this.request<Me>("GET", "/me");

  // Businesses
  createBusiness = (b: {
    name: string;
    currency?: string;
    pricesIncludeTax?: boolean;
    storeName?: string;
    timezone?: string;
  }) => this.request<Business>("POST", "/businesses", b);
  business = (bid: string) => this.request<Business>("GET", `/businesses/${bid}`);
  updateBusiness = (bid: string, b: { name: string; pricesIncludeTax: boolean; receiptFooter: string }) =>
    this.request<Business>("PUT", `/businesses/${bid}`, b);

  // Stores
  stores = (bid: string) => this.request<Store[]>("GET", `/businesses/${bid}/stores`);
  createStore = (bid: string, s: Partial<Pick<Store, "name" | "code" | "address" | "phone" | "timezone">>) =>
    this.request<Store>("POST", `/businesses/${bid}/stores`, s);
  store = (sid: string) => this.request<Store>("GET", `/stores/${sid}`);
  updateStore = (sid: string, s: Pick<Store, "name" | "code" | "address" | "phone" | "timezone">) =>
    this.request<Store>("PUT", `/stores/${sid}`, s);

  // Categories
  categories = (bid: string) => this.request<Category[]>("GET", `/businesses/${bid}/categories`);
  createCategory = (bid: string, name: string) =>
    this.request<Category>("POST", `/businesses/${bid}/categories`, { name });
  updateCategory = (bid: string, cid: string, name: string) =>
    this.request<Category>("PUT", `/businesses/${bid}/categories/${cid}`, { name });
  deleteCategory = (bid: string, cid: string) =>
    this.request<void>("DELETE", `/businesses/${bid}/categories/${cid}`);

  // Products (business catalog)
  products = (
    bid: string,
    q?: { q?: string; barcode?: string; active?: boolean; categoryId?: string; limit?: number; offset?: number },
  ) => this.request<Page<Product>>("GET", `/businesses/${bid}/products${qs(q)}`);
  product = (bid: string, pid: string) => this.request<Product>("GET", `/businesses/${bid}/products/${pid}`);
  createProduct = (bid: string, p: ProductInput) => this.request<Product>("POST", `/businesses/${bid}/products`, p);
  updateProduct = (bid: string, pid: string, p: ProductInput) =>
    this.request<Product>("PUT", `/businesses/${bid}/products/${pid}`, p);
  deleteProduct = (bid: string, pid: string) => this.request<void>("DELETE", `/businesses/${bid}/products/${pid}`);

  // Register (store)
  /**
   * Active products with the store's price and stock. With updatedSince: every product whose product row, store
   * price or stock changed since then, INCLUDING inactive/deleted ones (active=false → drop it from the cache).
   */
  catalog = (sid: string, q?: { q?: string; barcode?: string; updatedSince?: string; limit?: number; offset?: number }) =>
    this.request<Page<CatalogItem>>("GET", `/stores/${sid}/catalog${qs(q)}`);
  createSale = (sid: string, s: SaleInput) => this.request<Sale>("POST", `/stores/${sid}/sales`, s);
  /** from/to: RFC 3339 times, or YYYY-MM-DD dates in the store's time zone (both days inclusive). */
  sales = (sid: string, q?: { from?: string; to?: string; q?: string; limit?: number; offset?: number }) =>
    this.request<Page<Sale>>("GET", `/stores/${sid}/sales${qs(q)}`);
  sale = (sid: string, id: string) => this.request<Sale>("GET", `/stores/${sid}/sales/${id}`);
  refund = (sid: string, saleId: string, r: RefundInput) =>
    this.request<Refund>("POST", `/stores/${sid}/sales/${saleId}/refunds`, r);
  dailyReport = (sid: string, date?: string) =>
    this.request<DailyReport>("GET", `/stores/${sid}/reports/daily${qs({ date })}`);

  // Inventory (store)
  inventory = (sid: string, q?: { q?: string; lowStock?: boolean; limit?: number; offset?: number }) =>
    this.request<Page<InventoryItem>>("GET", `/stores/${sid}/inventory${qs(q)}`);
  adjustStock = (
    sid: string,
    a: { productId: string; change?: number; setTo?: number; reason: AdjustmentReason; note?: string },
  ) => this.request<InventoryItem>("POST", `/stores/${sid}/inventory/adjustments`, a);
  updateStockSettings = (sid: string, pid: string, s: { priceOverride: number | null; reorderLevel: number }) =>
    this.request<InventoryItem>("PUT", `/stores/${sid}/inventory/${pid}`, s);
  movements = (sid: string, pid: string) =>
    this.request<StockMovement[]>("GET", `/stores/${sid}/inventory/${pid}/movements`);

  // Staff
  businessMembers = (bid: string) => this.request<Member[]>("GET", `/businesses/${bid}/members`);
  addBusinessMember = (bid: string, email: string, role: "admin") =>
    this.request<Member>("POST", `/businesses/${bid}/members`, { email, role });
  removeBusinessMember = (bid: string, uid: string) =>
    this.request<void>("DELETE", `/businesses/${bid}/members/${uid}`);
  storeMembers = (sid: string) => this.request<Member[]>("GET", `/stores/${sid}/members`);
  addStoreMember = (sid: string, email: string, role: "manager" | "cashier") =>
    this.request<Member>("POST", `/stores/${sid}/members`, { email, role });
  removeStoreMember = (sid: string, uid: string) => this.request<void>("DELETE", `/stores/${sid}/members/${uid}`);

  // Online orders (optional module; these answer 404 when the server has it off)
  channelProviders = () => this.request<ChannelProviders>("GET", "/channels/providers");
  channels = (sid: string) => this.request<ChannelConnection[]>("GET", `/stores/${sid}/channels`);
  saveChannel = (sid: string, provider: ChannelProvider, c: ChannelConnectionInput) =>
    this.request<ChannelConnection>("PUT", `/stores/${sid}/channels/${provider}`, c);
  deleteChannel = (sid: string, provider: ChannelProvider) =>
    this.request<void>("DELETE", `/stores/${sid}/channels/${provider}`);
  /** Send the online menu now (it is also sent a minute after listing changes). */
  pushChannelMenu = (sid: string, provider: ChannelProvider) =>
    this.request<{ queued: boolean }>("POST", `/stores/${sid}/channels/${provider}/menu-sync`);
  /** Open or close the store for online orders (all the connection's platforms when none are given). */
  setChannelStoreOpen = (sid: string, provider: ChannelProvider, open: boolean, platforms?: string[]) =>
    this.request<{ queued: boolean }>("POST", `/stores/${sid}/channels/${provider}/store-status`, { open, platforms });
  channelJobs = (sid: string, provider: ChannelProvider) =>
    this.request<ChannelJob[]>("GET", `/stores/${sid}/channels/${provider}/jobs`);
  retryChannelJobs = (sid: string, provider: ChannelProvider) =>
    this.request<{ queued: boolean }>("POST", `/stores/${sid}/channels/${provider}/jobs/retry`);
  channelItems = (sid: string, q?: { q?: string; listed?: boolean; limit?: number; offset?: number }) =>
    this.request<Page<ChannelItem>>("GET", `/stores/${sid}/channel-items${qs(q)}`);
  updateChannelItem = (sid: string, pid: string, c: { listed?: boolean; available?: boolean; syncStock?: boolean }) =>
    this.request<ChannelItem>("PUT", `/stores/${sid}/channel-items/${pid}`, c);
  /** status: "open" (placed, accepted, ready), one status, or all when omitted. */
  onlineOrders = (sid: string, q?: { status?: "open" | OnlineOrderStatus; limit?: number; offset?: number }) =>
    this.request<Page<OnlineOrder>>("GET", `/stores/${sid}/online-orders${qs(q)}`);
  onlineOrder = (sid: string, id: string) => this.request<OnlineOrder>("GET", `/stores/${sid}/online-orders/${id}`);
  /** Accept (deducts stock), ready, dispatched, completed, or cancelled (reason required; the customer sees it). */
  setOnlineOrderStatus = (sid: string, id: string, status: Exclude<OnlineOrderStatus, "placed">, reason?: string) =>
    this.request<OnlineOrder>("POST", `/stores/${sid}/online-orders/${id}/status`, { status, reason });
  /** Sandbox provider only: a test order from the online menu. */
  simulateOnlineOrder = (sid: string) => this.request<OnlineOrder>("POST", `/stores/${sid}/online-orders/simulate`);

  // Platform (operators of the hosted service)
  platformBusinesses = (q?: { q?: string; limit?: number; offset?: number }) =>
    this.request<Page<Business>>("GET", `/platform/businesses${qs(q)}`);
  setPlan = (bid: string, plan: Plan) => this.request<Business>("PUT", `/platform/businesses/${bid}/plan`, { plan });
}
