// Restaurant module ("hotel" in South Asian usage): /businesses/:bid/restaurant/… and /stores/:sid/restaurant/…
// Quantities are decimals (0.25 kg); money is minor units; tax in basis points (GST on food: 500 = 5%).
import type { PaymentMethod } from "./types";

export type FoodType = "veg" | "non_veg" | "egg";
export type IngredientUnit = "g" | "kg" | "ml" | "l" | "each";
export type RestaurantOrderType = "dine_in" | "takeaway" | "delivery" | "online";
export type RestaurantOrderStatus = "open" | "billed" | "paid" | "cancelled";
export type OnlineStatus = "placed" | "accepted" | "ready" | "dispatched" | "completed" | "cancelled";
export type KOTStatus = "new" | "preparing" | "ready" | "served" | "cancelled";

export interface MenuCategory {
  id: string;
  name: string;
  position: number;
}

export interface RecipeLine {
  ingredientId: string;
  name: string;
  unit: IngredientUnit;
  /** Per portion, in the ingredient's unit. */
  quantity: number;
}

/** A dish at one outlet (in `menu()` answers). */
export interface OutletStatus {
  /** Price here (outlet override, else menu price). */
  price: number;
  /** This outlet's own price, or null for the menu price. Send it back with setOutletItem to keep it. */
  priceOverride: number | null;
  /** Staff switch: off = "86'd" for now. */
  enabled: boolean;
  /** Portions the ingredients on hand allow; null = no recipe, stock not tracked. */
  portionsLeft: number | null;
  /** Enabled and (no recipe or ≥ 1 portion left). Drives online sold-out too. */
  available: boolean;
}

export interface MenuItem {
  id: string;
  categoryId: string | null;
  name: string;
  /** Quick-entry code at the till, e.g. "CB". */
  shortCode: string;
  description: string;
  price: number;
  taxRateBps: number;
  foodType: FoodType;
  /** KOTs are split by station: "kitchen", "bar"… */
  station: string;
  active: boolean;
  recipe: RecipeLine[];
  updatedAt: string;
  outlet?: OutletStatus;
}

export interface MenuItemInput {
  categoryId?: string | null;
  name: string;
  shortCode?: string;
  description?: string;
  price: number;
  /** Default 500 (5%). */
  taxRateBps?: number;
  foodType?: FoodType;
  station?: string;
  /** Activating counts against "restaurant.menu_items" (Free: 100). */
  active?: boolean;
  /** Replaces the recipe when given. */
  recipe?: { ingredientId: string; quantity: number }[];
}

export interface Ingredient {
  id: string;
  name: string;
  unit: IngredientUnit;
  /** Per unit. */
  cost: number;
  updatedAt: string;
}

export interface StockLine {
  ingredient: Ingredient;
  quantity: number;
  reorderLevel: number;
  low: boolean;
}

export type StockReason = "purchase" | "count" | "waste" | "correction";

export interface IngredientMovement {
  id: string;
  change: number;
  reason: StockReason | "kot" | "kot_cancelled";
  note: string;
  kotId: string | null;
  createdAt: string;
}

export interface Table {
  id: string;
  name: string;
  area: string;
  seats: number;
  active: boolean;
}

export interface FloorTable {
  table: Table;
  order: {
    id: string;
    number: number;
    status: RestaurantOrderStatus;
    covers: number;
    total: number;
    /** Lines not sent to the kitchen yet. */
    unsent: number;
    readyKots: number;
    openedAt: string;
    waiterName: string;
  } | null;
}

export interface OrderLine {
  id: string;
  /** null: an online item not on our menu. */
  itemId: string | null;
  name: string;
  station: string;
  quantity: number;
  unitPrice: number;
  taxRateBps: number;
  note: string;
  amount: number;
  /** null: not sent to the kitchen yet. */
  kotId: string | null;
  kotNumber: number | null;
  voided: boolean;
  voidReason: string;
}

export interface RestaurantPayment {
  id: string;
  method: PaymentMethod | "online";
  amount: number;
  reference: string;
  createdAt: string;
}

export interface OnlineInfo {
  provider: string;
  platform: string;
  externalId: string;
  /** Shown to staff and riders, e.g. "SW-778". */
  platformOrderId: string;
  status: OnlineStatus;
  paymentMethod: string;
  /**
   * What the platform charged the customer (lines + charges − discount, tax included). Completion records this as
   * the "online" payment; it can differ from the order total (our lines) by the platform's charges and discounts.
   */
  platformTotal: number | null;
  /** Packaging, delivery… */
  platformCharges: number;
  /** Promotions. */
  platformDiscount: number;
  platformTax: number | null;
  rider: { status: string; name: string; phone: string };
}

export interface RestaurantOrder {
  id: string;
  storeId: string;
  number: number;
  /** e.g. "MAIN-0042" */
  orderNo: string;
  type: RestaurantOrderType;
  /** pos, swiggy, zomato… */
  channel: string;
  table: Table | null;
  covers: number;
  /** Online orders stay "open" until completed (paid on the platform); see online.status. */
  status: RestaurantOrderStatus;
  customer: { name: string; phone: string; address: string };
  note: string;
  discountBps: number;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  paid: number;
  change: number;
  balance: number;
  cancelReason: string;
  waiterName: string;
  lines: OrderLine[];
  kots: { id: string; number: number; station: string; status: KOTStatus }[];
  payments: RestaurantPayment[];
  online: OnlineInfo | null;
  createdAt: string;
  billedAt: string | null;
  closedAt: string | null;
}

export interface OrderLineInput {
  itemId: string;
  quantity: number;
  /** "less spicy", add-ons… printed on the KOT. */
  note?: string;
}

export interface RestaurantOrderInput {
  /** Optional client UUID: sending the same order again returns it. */
  id?: string;
  type: "dine_in" | "takeaway" | "delivery";
  /** Dine-in: a free table (409 if it has a running order). */
  tableId?: string;
  covers?: number;
  customer?: { name?: string; phone?: string; address?: string };
  note?: string;
  lines?: OrderLineInput[];
}

export interface KOT {
  id: string;
  number: number;
  orderId: string;
  orderNumber: number;
  orderType: RestaurantOrderType;
  channel: string;
  tableName: string | null;
  station: string;
  status: KOTStatus;
  lines: { name: string; quantity: number; note: string; voided: boolean }[];
  createdAt: string;
  updatedAt: string;
}

export interface RestaurantDailyReport {
  date: string;
  /** Paid orders closed that day. */
  orders: number;
  covers: number;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  averageBill: number;
  cancelled: number;
  /** Open or billed right now. */
  running: number;
  /** dine_in, takeaway, delivery, swiggy, zomato… */
  byChannel: { channel: string; orders: number; total: number }[];
  /** By method, net of change. "online" = paid on the platform. */
  payments: Record<PaymentMethod | "online", number>;
  topItems: { itemId: string | null; name: string; quantity: number; amount: number }[];
  /** Ingredients the kitchen used that day (net of cancelled tickets), at current cost. */
  consumption: { ingredientId: string; name: string; unit: IngredientUnit; quantity: number; cost: number }[];
  foodCost: number;
}

// Online ordering (Swiggy, Zomato… through UrbanPiper or the sandbox). Only on servers with ONLINE_ORDERS_ENABLED.

export interface OnlineConnection {
  id: string;
  storeId: string;
  provider: "urbanpiper" | "sandbox" | (string & {});
  platforms: string[];
  /** The outlet's ID at the provider. */
  locationRef: string;
  enabled: boolean;
  credentialFields: string[];
  hasCredentials: boolean;
  /** Ends in "<token>" except right after creating or rotating (then webhookToken is set once). */
  webhookUrl: string;
  webhookToken?: string;
  pendingJobs: number;
  failedJobs: number;
  lastError: string;
  createdAt: string;
  updatedAt: string;
}

export interface OnlineConnectionInput {
  platforms: string[];
  locationRef?: string;
  enabled?: boolean;
  /** Omit to keep the saved ones. */
  credentials?: Record<string, string>;
  rotateWebhookToken?: boolean;
}

export interface OnlineItem {
  itemId: string;
  name: string;
  shortCode: string;
  category: string;
  price: number;
  listed: boolean;
  /** What customers see: switched on at the outlet and ingredients allow it. */
  inStock: boolean;
}

export interface OnlineJob {
  id: number;
  kind: "menu" | "stock" | "store_status" | "order_status";
  attempts: number;
  status: "pending" | "done" | "failed";
  lastError: string;
  runAfter: string;
  doneAt: string | null;
  createdAt: string;
}
