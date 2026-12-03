// Restaurant module ("hotel" in South Asian usage): /businesses/:bid/restaurant/… and /stores/:sid/restaurant/…
// Quantities are decimals (0.25 kg); money is minor units; tax in basis points (GST on food: 500 = 5%).
import type { EInvoice, PaymentMethod, TaxAmount } from "./types";

export type FoodType = "veg" | "non_veg" | "egg";
export type IngredientUnit = "g" | "kg" | "ml" | "l" | "each";
export type RestaurantOrderType = "dine_in" | "takeaway" | "delivery" | "online";
export type RestaurantOrderStatus = "open" | "billed" | "paid" | "cancelled";
export type OnlineStatus = "placed" | "accepted" | "ready" | "dispatched" | "completed" | "cancelled";
export type KOTStatus = "new" | "preparing" | "ready" | "served" | "cancelled";
/** Where a dish is sold (menus by channel). An empty list = every channel. */
export type SalesChannel = "dine_in" | "takeaway" | "delivery" | "online";

export interface MenuCategory {
  id: string;
  name: string;
  position: number;
  /** Channels its dishes are sold on; [] = all. Dishes may narrow it. */
  channels: SalesChannel[];
  /** Serving hours at the outlet ("HH:MM"; end before start wraps past midnight); both null = all day. */
  availableFrom: string | null;
  availableTo: string | null;
}

export interface MenuCategoryInput {
  name: string;
  position?: number;
  channels?: SalesChannel[];
  availableFrom?: string | null;
  availableTo?: string | null;
}

/** A way a dish is sold (half/full, sizes), at its own price. recipeScale scales the recipe (0.5 = half). */
export interface MenuVariant {
  id: string;
  name: string;
  price: number;
  recipeScale: number;
}

export interface MenuAddon {
  id: string;
  name: string;
  price: number;
}

/** A choice on a dish: at least minSelect, at most maxSelect of its add-ons. */
export interface MenuAddonGroup {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number;
  addons: MenuAddon[];
}

export interface ComboPart {
  itemId: string;
  name: string;
  quantity: number;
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
  /** Price here (outlet override, else its price zone's, else the menu price). */
  price: number;
  /** This outlet's own price, or null for the zone/menu price. Send it back with setOutletItem to keep it. */
  priceOverride: number | null;
  /** The price of the outlet's price zone, or null (no zone, or the dish isn't priced in it). */
  zonePrice: number | null;
  /** Head office's chain rules keep this caller from changing the price / the on-off switch here. */
  priceLocked: boolean;
  switchLocked: boolean;
  /** Staff switch: off = "86'd" for now. */
  enabled: boolean;
  /** Portions the ingredients on hand allow; null = no recipe, stock not tracked. */
  portionsLeft: number | null;
  /** Inside its serving hours now (its own, else its category's). */
  inWindow: boolean;
  /** Channels it is sold on here (its own, else its category's); [] = all. */
  channels: SalesChannel[];
  /** Enabled, in its hours and (no recipe or ≥ 1 portion left). Drives online sold-out too. */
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
  /** Used when no tax rate is chosen. */
  taxRateBps: number;
  /** A core tax rate (components such as CGST + SGST, IGST across regions). */
  taxRateId: string | null;
  /** HSN / SAC. */
  taxCode: string;
  foodType: FoodType;
  /** KOTs are split by station: "kitchen", "bar"… */
  station: string;
  kind: "dish" | "combo";
  /** Per portion on takeaway and delivery orders. */
  packagingCharge: number;
  channels: SalesChannel[];
  availableFrom: string | null;
  availableTo: string | null;
  active: boolean;
  recipe: RecipeLine[];
  variants: MenuVariant[];
  addonGroups: MenuAddonGroup[];
  /** Combos: the dishes in it. */
  comboParts: ComboPart[];
  updatedAt: string;
  outlet?: OutletStatus;
}

export interface MenuItemInput {
  categoryId?: string | null;
  name: string;
  shortCode?: string;
  description?: string;
  price: number;
  /** Default 500 (5%); used when no taxRateId. */
  taxRateBps?: number;
  /** "" = none. */
  taxRateId?: string;
  taxCode?: string;
  foodType?: FoodType;
  station?: string;
  kind?: "dish" | "combo";
  packagingCharge?: number;
  channels?: SalesChannel[];
  availableFrom?: string | null;
  availableTo?: string | null;
  /** Activating counts against "restaurant.menu_items" (Free: 100). */
  active?: boolean;
  /** Replaces the recipe when given. */
  recipe?: { ingredientId: string; quantity: number }[];
  /** Replace the dish's variants / add-on groups / combo parts when given; send ids back to keep them. */
  variants?: { id?: string; name: string; price: number; recipeScale?: number }[];
  addonGroups?: { id?: string; name: string; minSelect: number; maxSelect: number; addons: { id?: string; name: string; price: number }[] }[];
  comboParts?: { itemId: string; quantity: number }[];
}

export interface Ingredient {
  id: string;
  name: string;
  unit: IngredientUnit;
  /** Per unit. Receiving goods sets it to the price paid; production to what the batch cost. */
  cost: number;
  updatedAt: string;
  /** Prep (semi-finished) item made in batches: one batch of `yield` uses prepRecipe. */
  prep: boolean;
  yield: number;
  prepRecipe: RecipeLine[];
}

export interface IngredientInput {
  name: string;
  unit: IngredientUnit;
  cost?: number;
  prep?: boolean;
  yield?: number;
  prepRecipe?: { ingredientId: string; quantity: number }[];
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
  reason: StockReason | "kot" | "kot_cancelled" | "production" | "production_use" | "transfer_out" | "transfer_in";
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
  /** In the code printed on the table (QR ordering); null until one is made. */
  qrToken: string | null;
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
    /** Items guests ordered from the QR code, waiting for a waiter. */
    guestLines: number;
    /** Unpaid checks split off this order. */
    checks: number;
    openedAt: string;
    waiterName: string;
  } | null;
}

export interface OrderLineModifier {
  id: string;
  group: string;
  name: string;
  price: number;
}

export interface OrderLine {
  id: string;
  /** null: an online item not on our menu. */
  itemId: string | null;
  variantId: string | null;
  /** With the variant: "Chicken biryani (Half)". */
  name: string;
  station: string;
  quantity: number;
  /** Variant price + add-ons. */
  unitPrice: number;
  taxRateBps: number;
  taxCode: string;
  note: string;
  modifiers: OrderLineModifier[];
  /** Combos: the dishes in it (the KOT lists them). */
  parts: ComboPart[];
  /** 0 = no course. */
  course: number;
  /** 0 = shared. */
  seat: number;
  /** Ordered by the guest from the table's QR code. */
  guest: boolean;
  /** Guest lines wait for a waiter before they can go to the kitchen. */
  accepted: boolean;
  /** Unit price × quantity. */
  amount: number;
  /** Its share of the bill discount. */
  discount: number;
  taxable: number;
  tax: number;
  total: number;
  /** As stored when the order last changed (CGST/SGST, IGST, VAT…). */
  taxComponents: TaxAmount[];
  /** null: not sent to the kitchen yet. */
  kotId: string | null;
  kotNumber: number | null;
  voided: boolean;
  voidReason: string;
  /** How much of the line credit notes gave back (paid bills). */
  refundedQuantity: number;
}

export interface RestaurantPayment {
  id: string;
  method: PaymentMethod | "online";
  /** Towards the bill (cash may be more: see change). */
  amount: number;
  /** On top, for the staff; not revenue. */
  tip: number;
  change: number;
  reference: string;
  createdAt: string;
}

/** A service or packaging charge, with its tax. */
export interface OrderCharge {
  kind: "service" | "packaging";
  name: string;
  /** Service charge rate. */
  rateBps: number;
  taxCode: string;
  taxable: number;
  tax: number;
  total: number;
  taxComponents: TaxAmount[];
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
  /** A core customer: B2B bill with their tax ID, "account" payments, place of supply. */
  customerId: string | null;
  /** taxId and region come from the linked customer. */
  customer: { name: string; phone: string; address: string; taxId: string; region: string };
  note: string;
  discountBps: number;
  subtotal: number;
  discount: number;
  /** Lines and charges. */
  tax: number;
  /** Service and packaging charges with their tax (in total). */
  chargesTotal: number;
  charges: OrderCharge[];
  serviceChargeBps: number;
  roundOff: number;
  total: number;
  paid: number;
  change: number;
  /** On top of the bill, not revenue. */
  tips: number;
  /** Loyalty points the linked customer earned when it was paid (online orders: the customer matched by phone). */
  pointsEarned: number;
  /** Credit notes against this bill so far. */
  refunded: number;
  refunds: RestaurantRefundRef[];
  balance: number;
  /** Given when the bill is first printed, e.g. "MAIN/00042"; "" before. */
  invoiceNo: string;
  sellerRegion: string;
  placeOfSupply: string;
  interRegion: boolean;
  /** Tax by component over lines and charges, for the bill. */
  taxSummary: TaxAmount[];
  /** Set on a check split off another order. */
  parentId: string | null;
  mergedInto: string | null;
  /** Checks split off this order. */
  checks: { id: string; number: number; orderNo: string; status: RestaurantOrderStatus; total: number; paid: number }[];
  pendingGuestLines: number;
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
  /** Optional client UUID: sending the same line again adds nothing (offline replays). */
  id?: string;
  itemId: string;
  /** Required for dishes with variants. */
  variantId?: string;
  /** Add-on IDs, within each group's min/max. */
  addons?: string[];
  quantity: number;
  /** "less spicy"… printed on the KOT. */
  note?: string;
  /** 0 = none; "fire course N" sends course N. */
  course?: number;
  /** 0 = shared; split by seat uses it. */
  seat?: number;
}

export interface RestaurantOrderInput {
  /** Optional client UUID: sending the same order again returns it. */
  id?: string;
  type: "dine_in" | "takeaway" | "delivery";
  /** Dine-in: a free table (409 if it has a running order). */
  tableId?: string;
  covers?: number;
  /** A core customer (CustomerPicker). */
  customerId?: string;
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
  /** 0 = no course. */
  course: number;
  status: KOTStatus;
  lines: {
    name: string;
    quantity: number;
    note: string;
    modifiers: OrderLineModifier[];
    parts: ComboPart[];
    seat: number;
    voided: boolean;
  }[];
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

// Billing rules, invoices, splitting -----------------------------------------------------------------------------

export interface RestaurantSettings {
  /** % of the food's value before tax, in basis points (1000 = 10%); 0 = none. */
  serviceChargeBps: number;
  serviceChargeTypes: ("dine_in" | "takeaway" | "delivery")[];
  /** A core tax rate for the service charge; "" = not taxed. */
  serviceChargeTaxRateId: string;
  serviceChargeTaxCode: string;
  /** Bill discounts above this need a manager or a manager's PIN. */
  discountApprovalBps: number;
  /** Guests may order from the table's QR code. */
  qrOrdering: boolean;
  /** This outlet is a central kitchen: the business's other outlets send it indents. */
  centralKitchen: boolean;
}

export interface InvoiceSeller {
  name: string;
  legalName: string;
  taxId: string;
  /** GSTIN, VAT No… */
  taxIdLabel: string;
  region: string;
  address: string;
  /** FSSAI licence in India. */
  foodLicence: string;
  storeName: string;
  currency: string;
}

export interface RestaurantInvoice {
  order: RestaurantOrder;
  seller: InvoiceSeller;
  /** India B2B IRN + signed QR, Saudi ZATCA QR; null when none. Print signedQr as a QR code. */
  eInvoice: EInvoice | null;
}

export type SplitInput =
  | { mode: "items"; checks: string[][] }
  | { mode: "equal"; parts: number }
  | { mode: "seat" };

export interface TableQR {
  tableId: string;
  token: string;
  /** /public/restaurant/qr/<token> on the API: the page guests open. */
  path: string;
}

// Reservations and waitlist ---------------------------------------------------------------------------------------

export type ReservationStatus = "booked" | "waiting" | "seated" | "cancelled" | "no_show";

export interface Reservation {
  id: string;
  kind: "reservation" | "waitlist";
  name: string;
  phone: string;
  partySize: number;
  reservedFor: string | null;
  /** Waitlist: minutes quoted. */
  quotedWait: number | null;
  tableId: string | null;
  tableName: string | null;
  status: ReservationStatus;
  notes: string;
  orderId: string | null;
  seatedAt: string | null;
  createdAt: string;
  /** Waitlist: minutes waited so far. */
  waiting: number;
}

export interface ReservationInput {
  kind: "reservation" | "waitlist";
  name: string;
  phone?: string;
  partySize: number;
  /** RFC 3339; reservations only. */
  reservedFor?: string;
  quotedWait?: number;
  tableId?: string;
  notes?: string;
  /** Updates: booked / waiting, cancelled, no_show. */
  status?: ReservationStatus;
}

// Purchasing, prep, wastage, counts --------------------------------------------------------------------------------

export interface PurchaseLine {
  ingredientId: string;
  name: string;
  unit: IngredientUnit;
  quantity: number;
  unitCost: number;
  amount: number;
  /** Purchase orders: received so far. */
  received: number;
}

export interface RestaurantPurchaseOrder {
  id: string;
  number: number;
  /** "MAIN/PO/00001" */
  poNo: string;
  supplier: { id: string; name: string };
  status: "open" | "partial" | "received" | "cancelled";
  expectedOn: string | null;
  note: string;
  total: number;
  lines: PurchaseLine[];
  createdAt: string;
}

export interface PurchaseLineInput {
  ingredientId: string;
  quantity: number;
  unitCost: number;
}

export interface GoodsReceipt {
  id: string;
  number: number;
  /** "MAIN/GRN/00001" */
  grnNo: string;
  supplier: { id: string; name: string };
  purchaseOrderId: string | null;
  supplierBillNo: string;
  subtotal: number;
  tax: number;
  total: number;
  note: string;
  lines: PurchaseLine[];
  createdAt: string;
}

export interface Production {
  id: string;
  ingredientId: string;
  name: string;
  unit: IngredientUnit;
  quantity: number;
  /** Of the inputs used. */
  cost: number;
  note: string;
  createdAt: string;
}

export type WasteReason = "spoiled" | "expired" | "overcooked" | "dropped" | "returned" | "staff_meal" | "other";

export interface Wastage {
  id: string;
  ingredientId: string | null;
  itemId: string | null;
  name: string;
  quantity: number;
  reason: WasteReason;
  cost: number;
  note: string;
  createdAt: string;
}

export interface WastageReport {
  from: string;
  to: string;
  cost: number;
  byReason: { key: string; count: number; cost: number }[];
  byItem: { key: string; count: number; cost: number }[];
  entries: Wastage[];
}

export interface RestaurantStockCount {
  id: string;
  note: string;
  varianceCost: number;
  lines: {
    ingredientId: string;
    name: string;
    unit: IngredientUnit;
    expected: number;
    counted: number;
    /** counted − expected */
    variance: number;
    varianceCost: number;
  }[];
  createdAt: string;
}

// Refunds (credit notes) ---------------------------------------------------------------------------------------

export type RefundMethod = "cash" | "card" | "upi" | "other" | "account" | "points" | "voucher";

export interface RestaurantRefundInput {
  /** A client UUID: sending it again makes the refund once. */
  id: string;
  /** Portions of bill lines (their service/packaging charges follow in proportion)… */
  lines?: { lineId: string; quantity: number }[];
  /** …or an amount (minor units) spread over the whole bill. */
  amount?: number;
  /** account: off the customer's dues; points: back to their points; voucher: back on the voucher paid with. */
  method: RefundMethod;
  /** Required. */
  reason: string;
  approvalPin?: string;
  /** Give it back as a new store-credit voucher (method becomes voucher; print voucherCode). */
  storeCredit?: boolean;
  /** 0 = no expiry. */
  storeCreditDays?: number;
}

export interface RestaurantRefundLine {
  lineId: string | null;
  chargeKind: "service" | "packaging" | null;
  name: string;
  taxCode: string;
  /** 0: a share of an amount refund. */
  quantity: number;
  amount: number;
  taxable: number;
  tax: number;
  components: TaxAmount[];
}

export interface RestaurantRefund {
  id: string;
  orderId: string;
  orderNo: string;
  /** The bill refunded. */
  invoiceNo: string;
  number: number;
  /** e.g. "MAIN/CN/00001". */
  creditNoteNo: string;
  /** Tax and round-off included. */
  amount: number;
  taxable: number;
  tax: number;
  roundOff: number;
  method: RefundMethod;
  /** Store credit issued or the voucher refilled: print it. */
  voucherCode: string;
  reason: string;
  userName: string;
  approverName: string;
  customer: RestaurantOrder["customer"];
  taxSummary: TaxAmount[];
  lines: RestaurantRefundLine[];
  createdAt: string;
}

export interface RestaurantRefundRef {
  id: string;
  creditNoteNo: string;
  amount: number;
  method: RefundMethod;
  reason: string;
  createdAt: string;
}

export interface RestaurantCreditNote {
  refund: RestaurantRefund;
  seller: InvoiceSeller;
  eInvoice: EInvoice | null;
}

// Central kitchen ------------------------------------------------------------------------------------------------

export interface KitchenRef {
  id: string;
  name: string;
  code: string;
}

export type IndentStatus = "requested" | "approved" | "rejected" | "dispatched" | "received" | "cancelled";

export interface IndentLine {
  ingredientId: string;
  name: string;
  unit: IngredientUnit;
  /** A prep item: the kitchen makes it with a production entry. */
  prep: boolean;
  requested: number;
  /** null until the kitchen approves. */
  approved: number | null;
  /** On hand at the kitchen now. */
  kitchenStock: number;
}

export interface Indent {
  id: string;
  number: number;
  /** e.g. "MAIN/IND/00001" (the outlet's series). */
  indentNo: string;
  /** The outlet asking. */
  store: KitchenRef;
  kitchen: KitchenRef;
  status: IndentStatus;
  neededBy: string | null;
  note: string;
  /** The kitchen's note (why rejected…). */
  reply: string;
  transferId: string | null;
  lines: IndentLine[];
  createdAt: string;
  updatedAt: string;
}

export interface KitchenTransferLine {
  ingredientId: string;
  name: string;
  unit: IngredientUnit;
  sent: number;
  received: number | null;
  /** Per unit, when it left the kitchen. */
  unitCost: number;
  /** Sent, at cost. */
  value: number;
  /** Why a different quantity arrived. */
  note: string;
}

export interface KitchenTransfer {
  id: string;
  number: number;
  /** e.g. "CK/TR/00001" (the kitchen's series). */
  transferNo: string;
  from: KitchenRef;
  to: KitchenRef;
  indentId: string | null;
  indentNo: string;
  status: "dispatched" | "received";
  value: number;
  receivedValue: number;
  note: string;
  receiveNote: string;
  /** Something arrived in a different quantity (audited). */
  discrepancy: boolean;
  lines: KitchenTransferLine[];
  createdAt: string;
  receivedAt: string | null;
}

export interface QtyLineInput {
  ingredientId: string;
  quantity: number;
  /** Receiving: why a different quantity arrived. */
  note?: string;
}

// ---- Chain controls (head office) ----

/** What outlet managers may change themselves. Head office (business owner/admin) is not bound by it. */
export interface RestaurantChainPolicy {
  /** Outlets set their own dish prices. */
  outletPrices: boolean;
  /** Outlets switch dishes on and off (stock-outs). */
  outletSwitch: boolean;
}

/** A named price list for a group of outlets; used by the outlet menu (and online menus) before the outlet override. */
export interface RestaurantPriceZone {
  id: string;
  name: string;
  /** Outlets in this zone (an outlet is in at most one; saving moves them here). */
  storeIds: string[];
  /** A dish sold by variant (half/full) is priced per variant: `variantId` set, `name` like "Biryani (Half)". */
  prices: { itemId: string; variantId?: string; name: string; price: number }[];
}

export interface RestaurantPriceZoneInput {
  name: string;
  storeIds: string[];
  prices: { itemId: string; variantId?: string; price: number }[];
}
