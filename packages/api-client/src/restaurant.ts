import type { Query, Requester } from "./http";
import { qs } from "./http";
import type { Page, PaymentMethod } from "./types";
import type {
  FloorTable,
  Ingredient,
  IngredientUnit,
  KOT,
  KOTStatus,
  MenuCategory,
  MenuItem,
  MenuItemInput,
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
  createCategory = (bid: string, c: { name: string; position?: number }) =>
    this.request<MenuCategory>("POST", this.b(bid, "/categories"), c);
  updateCategory = (bid: string, id: string, c: { name: string; position?: number }) =>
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
  createIngredient = (bid: string, g: { name: string; unit: IngredientUnit; cost?: number }) =>
    this.request<Ingredient>("POST", this.b(bid, "/ingredients"), g);
  updateIngredient = (bid: string, id: string, g: { name: string; unit: IngredientUnit; cost?: number }) =>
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
  /** Unsent lines: anyone taking orders. Sent lines: managers, with a reason (ingredients stay used). */
  voidLine = (sid: string, id: string, lineId: string, reason?: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/lines/${lineId}/void`), { reason });
  /** Sends unsent lines to the kitchen: one KOT per station. 422 if nothing new. */
  sendKOT = (sid: string, id: string) => this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/kot`));
  moveTable = (sid: string, id: string, tableId: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/move`), { tableId });
  /** Prints the bill (all lines must be sent or voided). A discount needs the billing counter or a manager. */
  bill = (sid: string, id: string, discountBps = 0) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/bill`), { discountBps });
  /** Billed → open, to add items (before any payment). */
  reopen = (sid: string, id: string) => this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/reopen`));
  /** Split payments add up; paid in full closes the order and frees the table. Only cash can be overpaid (change). */
  pay = (sid: string, id: string, p: { method: PaymentMethod; amount: number; reference?: string }) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/payments`), p);
  /** Managers; not after payments. Tickets the kitchen hasn't started give their ingredients back. */
  cancel = (sid: string, id: string, reason: string) =>
    this.request<RestaurantOrder>("POST", this.s(sid, `/orders/${id}/cancel`), { reason });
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
