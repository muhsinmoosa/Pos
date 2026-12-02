import type { Query, Requester } from "./http";
import { qs } from "./http";
import type { Page, PaymentMethod } from "./types";
import type {
  FloorTable,
  GoodsReceipt,
  Ingredient,
  IngredientInput,
  KOT,
  KOTStatus,
  MenuCategory,
  MenuCategoryInput,
  MenuItem,
  MenuItemInput,
  Production,
  PurchaseLineInput,
  RestaurantPurchaseOrder,
  Reservation,
  ReservationInput,
  RestaurantInvoice,
  RestaurantSettings,
  SplitInput,
  RestaurantStockCount,
  TableQR,
  Wastage,
  WastageReport,
  WasteReason,
  OnlineConnection,
  OnlineConnectionInput,
  OnlineItem,
  OnlineJob,
  OnlineStatus,
  OrderLineInput,
  RestaurantDailyReport,
  RestaurantOrder,
  RestaurantOrderInput,
  RestaurantOrderStatus,
  RestaurantOrderType,
  StockLine,
  IngredientMovement,
  StockReason,
  Table,
} from "./restaurant-types";

/**
 * Restaurant module routes ("hotel" in South Asian usage). Only for businesses with "restaurant" in `modules`.
 * Flow: open an order (table / takeaway / delivery) → add lines → send KOT (kitchen tickets; recipe ingredients are
 * used) → kitchen marks tickets preparing / ready → bill (optional discount) → payments → paid (table free).
 * Online (Swiggy/Zomato) orders arrive by themselves: accept (sends the KOT) → ready → dispatched → completed.
 */
export class RestaurantClient {
  constructor(private request: Requester) {}

  private b = (bid: string, path: string) => `/businesses/${bid}/restaurant${path}`;
  private s = (sid: string, path: string, q?: Query) => `/stores/${sid}/restaurant${path}${qs(q)}`;

  // Menu, recipes, ingredients (business-wide; owners/admins edit)
  categories = (bid: string) => this.request<MenuCategory[]>("GET", this.b(bid, "/categories"));
  createCategory = (bid: string, c: MenuCategoryInput) =>
    this.request<MenuCategory>("POST", this.b(bid, "/categories"), c);
  updateCategory = (bid: string, id: string, c: MenuCategoryInput) =>
    this.request<MenuCategory>("PUT", this.b(bid, `/categories/${id}`), c);
  deleteCategory = (bid: string, id: string) => this.request<void>("DELETE", this.b(bid, `/categories/${id}`));
  /** The whole menu with recipes (archived items left out). */
  items = (bid: string, activeOnly?: boolean) =>
    this.request<MenuItem[]>("GET", this.b(bid, "/items") + qs({ active: activeOnly }));
  /** Free plan: 100 active items ("restaurant.menu_items"). */
  createItem = (bid: string, i: MenuItemInput) => this.request<MenuItem>("POST", this.b(bid, "/items"), i);
  updateItem = (bid: string, id: string, i: MenuItemInput) => this.request<MenuItem>("PUT", this.b(bid, `/items/${id}`), i);
  deleteItem = (bid: string, id: string) => this.request<void>("DELETE", this.b(bid, `/items/${id}`));
  ingredients = (bid: string) => this.request<Ingredient[]>("GET", this.b(bid, "/ingredients"));
  createIngredient = (bid: string, g: IngredientInput) =>
    this.request<Ingredient>("POST", this.b(bid, "/ingredients"), g);
  updateIngredient = (bid: string, id: string, g: IngredientInput) =>
    this.request<Ingredient>("PUT", this.b(bid, `/ingredients/${id}`), g);
  deleteIngredient = (bid: string, id: string) => this.request<void>("DELETE", this.b(bid, `/ingredients/${id}`));

  // Outlet menu
  /** Active dishes with this outlet's price and availability (item.outlet). */
  menu = (sid: string) => this.request<MenuItem[]>("GET", this.s(sid, "/menu"));
  /** Switch a dish on/off at the outlet and set its price here (null = menu price; send the current one to keep it). Managers. */
  setOutletItem = (sid: string, itemId: string, o: { enabled: boolean; priceOverride: number | null }) =>
    this.request<MenuItem>("PUT", this.s(sid, `/menu/${itemId}`), o);

  // Tables and floor
  tables = (sid: string) => this.request<Table[]>("GET", this.s(sid, "/tables"));
  createTable = (sid: string, t: { name: string; area?: string; seats?: number }) =>
    this.request<Table>("POST", this.s(sid, "/tables"), t);
  /** active: false removes the table (not while it has a running order). */
  updateTable = (sid: string, id: string, t: { name: string; area?: string; seats?: number; active: boolean }) =>
    this.request<Table>("PUT", this.s(sid, `/tables/${id}`), t);
  /** Every table with its running order. */
  floor = (sid: string) => this.request<FloorTable[]>("GET", this.s(sid, "/floor"));

  // Orders
  /** status "running" = open + billed. date YYYY-MM-DD in the outlet's time zone. q: number, customer, platform ID. */
  orders = (
    sid: string,
    q?: {
      status?: RestaurantOrderStatus | "running";
      type?: RestaurantOrderType;
      date?: string;
      q?: string;
      limit?: number;
      offset?: number;
    },
  ) => this.request<Page<RestaurantOrder>>("GET", this.s(sid, "/orders", q));
  order = (sid: string, id: string) => this.request<RestaurantOrder>("GET", this.s(sid, `/orders/${id}`));
  createOrder = (sid: string, o: RestaurantOrderInput) => this.request<RestaurantOrder>("POST", this.s(sid, "/orders"), o);
  /** 422 if a dish is switched off at the outlet. */
  addLines = (sid: string, id: string, lines: OrderLineInput[]) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/lines`), { lines });
  /**
   * Unsent lines: anyone taking orders. Sent lines: a manager or a manager's PIN (403 without; 409 approvalPin when
   * wrong), with a reason; audited (ingredients stay used). Use with useApproval().
   */
  voidLine = (sid: string, id: string, lineId: string, reason?: string, approvalPin?: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/lines/${lineId}/void`), { reason, approvalPin });
  /**
   * Sends unsent (and accepted) lines to the kitchen: one KOT per station and course. course > 0 fires only that
   * course. requestId (a client UUID) makes a retry a no-op. 422 if nothing new.
   */
  sendKOT = (sid: string, id: string, o?: { course?: number; requestId?: string }) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/kot`), o ?? {});
  moveTable = (sid: string, id: string, tableId: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/move`), { tableId });
  /**
   * Prints the bill and gives it an invoice number (all lines must be sent or voided). A discount needs the billing
   * counter; above the outlet's discountApprovalBps a manager or a manager's PIN. Audited.
   */
  bill = (sid: string, id: string, discountBps = 0, approvalPin?: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/bill`), { discountBps, approvalPin });
  /** Billed → open, to add or void items (before any payment): a manager or a manager's PIN; audited. */
  reopen = (sid: string, id: string, reason?: string, approvalPin?: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/reopen`), { reason, approvalPin });
  /**
   * Split payments add up; paid in full closes the order and frees the table. Only cash can be overpaid (change).
   * "account" charges the linked customer's credit. tip is on top (not revenue). id (client UUID) makes a retry a
   * no-op. 409 field "shift" when the outlet requires an open shift ("Open a shift first"). "points" (409 field
   * "points" when short) needs the linked customer. Once paid: points earned (order.pointsEarned), the bill sent by
   * message to an opted-in customer, and a B2B e-invoice when e-invoicing is on (see invoice()).
   */
  pay = (
    sid: string,
    id: string,
    p: {
      id?: string;
      method: PaymentMethod;
      amount: number;
      tip?: number;
      reference?: string;
      /** method "voucher": the gift voucher or store credit code. */
      voucherCode?: string;
      /** card/upi taken with TakePayment (terminal or UPI QR): the succeeded intent's id. */
      intentId?: string;
    },
  ) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/payments`), p);
  /** A manager or a manager's PIN; not after payments; audited. Tickets the kitchen hasn't started give their ingredients back. */
  cancel = (sid: string, id: string, reason: string, approvalPin?: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/cancel`), { reason, approvalPin });
  /** Link a core customer ("" unlinks): B2B bill, "account" payments, inter-region tax by their region. */
  setOrderCustomer = (sid: string, id: string, customerId: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/customer`), { customerId });
  /** The billing counter: change or remove (0) the service charge. Audited. */
  setServiceCharge = (sid: string, id: string, bps: number) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/service-charge`), { bps });
  /** Splits a running, unpaid order into checks (each its own order and invoice). Returns this order, then the new checks. */
  split = (sid: string, id: string, s: SplitInput) =>
    this.request<RestaurantOrder[]>("POST", this.s(sid, `/orders/${id}/split`), s);
  /** Moves another open order's lines and tickets into this one (merge tables). */
  merge = (sid: string, id: string, otherOrderId: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/merge`), { orderId: otherOrderId });
  /** QR guest lines: accept (they can go to the kitchen) or reject (voided). */
  reviewGuestLines = (sid: string, id: string, r: { accept?: string[]; reject?: string[] }) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/guest-lines`), r);
  /** The order with the seller's legal details, for printing the bill. */
  invoice = (sid: string, id: string) => this.request<RestaurantInvoice>("GET", this.s(sid, `/orders/${id}/invoice`));
  /**
   * Online orders: accepted (sends the KOT), ready (also automatic when the kitchen marks every ticket ready),
   * dispatched, completed (paid on the platform), cancelled (reason required; managers once accepted).
   */
  setOnlineStatus = (sid: string, id: string, status: Exclude<OnlineStatus, "placed">, reason?: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/online-status`), { status, reason });

  // Kitchen display
  /** Default: active tickets (new, preparing, ready), oldest first. */
  kots = (sid: string, q?: { status?: KOTStatus; station?: string }) => this.request<KOT[]>("GET", this.s(sid, "/kots", q));
  /** Kitchen: preparing / ready. Waiters: served. Forward only. */
  setKOTStatus = (sid: string, kotId: string, status: "preparing" | "ready" | "served") =>
    this.request<KOT>("PUT", this.s(sid, `/kots/${kotId}/status`), { status });

  // Ingredient stock (managers)
  stock = (sid: string, lowOnly?: boolean) => this.request<StockLine[]>("GET", this.s(sid, "/stock", { low: lowOnly }));
  adjustStock = (
    sid: string,
    a: { ingredientId: string; change?: number; setTo?: number; reason?: StockReason; note?: string; reorderLevel?: number },
  ) => this.request<StockLine>("POST", this.s(sid, "/stock/adjustments"), a);
  movements = (sid: string, ingredientId: string) =>
    this.request<IngredientMovement[]>("GET", this.s(sid, `/stock/${ingredientId}/movements`));

  dailyReport = (sid: string, date?: string) =>
    this.request<RestaurantDailyReport>("GET", this.s(sid, "/reports/daily", { date }));
  /** Dates YYYY-MM-DD in the outlet's time zone (default today). */
  wastageReport = (sid: string, q?: { from?: string; to?: string }) =>
    this.request<WastageReport>("GET", this.s(sid, "/reports/wastage", q));

  // Outlet billing rules (managers change them)
  settings = (sid: string) => this.request<RestaurantSettings>("GET", this.s(sid, "/settings"));
  saveSettings = (sid: string, s: RestaurantSettings) => this.request<RestaurantSettings>("PUT", this.s(sid, "/settings"), s);
  /** A new QR code for a table (the old one stops working). Managers. */
  newTableQR = (sid: string, tableId: string) => this.request<TableQR>("POST", this.s(sid, `/tables/${tableId}/qr`));

  // Reservations and waitlist
  /** A day's reservations and waitlist (date "" = today); active leaves out seated, cancelled and no-shows. */
  reservations = (sid: string, q?: { date?: string; active?: boolean }) =>
    this.request<Reservation[]>("GET", this.s(sid, "/reservations", q));
  createReservation = (sid: string, r: ReservationInput) => this.request<Reservation>("POST", this.s(sid, "/reservations"), r);
  updateReservation = (sid: string, id: string, r: ReservationInput) =>
    this.request<Reservation>("PUT", this.s(sid, `/reservations/${id}`), r);
  /** Opens a dine-in order on the table (the reserved one when tableId is omitted). 409 if the table is busy. */
  seatReservation = (sid: string, id: string, tableId?: string) =>
    this.request<Reservation>("POST", this.s(sid, `/reservations/${id}/seat`), { tableId });

  // Buying ingredients (core can_purchase: managers, owners)
  purchaseOrders = (sid: string, status?: RestaurantPurchaseOrder["status"]) =>
    this.request<RestaurantPurchaseOrder[]>("GET", this.s(sid, "/purchase-orders", { status }));
  purchaseOrder = (sid: string, id: string) => this.request<RestaurantPurchaseOrder>("GET", this.s(sid, `/purchase-orders/${id}`));
  createPurchaseOrder = (sid: string, p: { supplierId: string; expectedOn?: string; note?: string; lines: PurchaseLineInput[] }) =>
    this.request<RestaurantPurchaseOrder>("POST", this.s(sid, "/purchase-orders"), p);
  cancelPurchaseOrder = (sid: string, id: string) =>
    this.request<RestaurantPurchaseOrder>("POST", this.s(sid, `/purchase-orders/${id}/cancel`));
  goodsReceipts = (sid: string) => this.request<GoodsReceipt[]>("GET", this.s(sid, "/goods-receipts"));
  goodsReceipt = (sid: string, id: string) => this.request<GoodsReceipt>("GET", this.s(sid, `/goods-receipts/${id}`));
  /** Stock goes up, ingredient costs become the price paid, the bill goes on the supplier's ledger. */
  receiveGoods = (
    sid: string,
    g: { supplierId: string; purchaseOrderId?: string; supplierBillNo?: string; tax?: number; note?: string; lines: PurchaseLineInput[] },
  ) => this.request<GoodsReceipt>("POST", this.s(sid, "/goods-receipts"), g);

  // Prep production, wastage, stock counts (managers)
  productions = (sid: string, date?: string) => this.request<Production[]>("GET", this.s(sid, "/production", { date }));
  /** Makes a prep item: its inputs leave stock, the quantity made joins it. */
  produce = (sid: string, p: { ingredientId: string; quantity: number; note?: string }) =>
    this.request<Production>("POST", this.s(sid, "/production"), p);
  /** An ingredient, or a dish (its recipe is written off). Audited at cost. */
  waste = (sid: string, w: { ingredientId?: string; itemId?: string; quantity: number; reason: WasteReason; note?: string }) =>
    this.request<Wastage>("POST", this.s(sid, "/wastage"), w);
  stockCounts = (sid: string) => this.request<RestaurantStockCount[]>("GET", this.s(sid, "/stock-counts"));
  stockCount = (sid: string, id: string) => this.request<RestaurantStockCount>("GET", this.s(sid, `/stock-counts/${id}`));
  /** Day-end count: stock becomes what was counted; the variance is kept and audited. */
  countStock = (sid: string, c: { note?: string; lines: { ingredientId: string; counted: number }[] }) =>
    this.request<RestaurantStockCount>("POST", this.s(sid, "/stock-counts"), c);

  // Online ordering (Swiggy, Zomato…): 404 on servers without ONLINE_ORDERS_ENABLED.
  /** details: what connecting to each provider needs. */
  onlineProviders = (sid: string) =>
    this.request<{
      providers: string[];
      details: { name: string; credentialFields: string[]; needsLocationRef: boolean }[];
      platforms: string[];
    }>("GET", this.s(sid, "/online/providers"));
  onlineConnections = (sid: string) => this.request<OnlineConnection[]>("GET", this.s(sid, "/online/connections"));
  /** Owners/admins. The response carries webhookToken once (new connection or rotation): show it then. */
  saveOnlineConnection = (sid: string, provider: string, c: OnlineConnectionInput) =>
    this.request<OnlineConnection>("PUT", this.s(sid, `/online/connections/${provider}`), c);
  deleteOnlineConnection = (sid: string, provider: string) =>
    this.request<void>("DELETE", this.s(sid, `/online/connections/${provider}`));
  syncOnlineMenu = (sid: string, provider: string) =>
    this.request<{ queued: boolean }>("POST", this.s(sid, `/online/connections/${provider}/menu-sync`));
  /** Open or close the outlet on the platforms (all when empty). */
  setOnlineStoreOpen = (sid: string, provider: string, open: boolean, platforms?: string[]) =>
    this.request<{ queued: boolean }>("POST", this.s(sid, `/online/connections/${provider}/store-status`), { open, platforms });
  onlineJobs = (sid: string, provider: string) =>
    this.request<OnlineJob[]>("GET", this.s(sid, `/online/connections/${provider}/jobs`));
  retryOnlineJobs = (sid: string, provider: string) =>
    this.request<{ queued: boolean }>("POST", this.s(sid, `/online/connections/${provider}/jobs/retry`));
  onlineItems = (sid: string, q?: { q?: string; listed?: boolean }) =>
    this.request<OnlineItem[]>("GET", this.s(sid, "/online/items", q));
  setOnlineListed = (sid: string, itemId: string, listed: boolean) =>
    this.request<OnlineItem>("PUT", this.s(sid, `/online/items/${itemId}`), { listed });
  /** Sandbox provider only: makes a test order; read it with order(). */
  simulateOnlineOrder = (sid: string) => this.request<{ orderId: string }>("POST", this.s(sid, "/online/simulate"));
}
