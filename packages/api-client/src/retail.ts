import type { Query, Requester } from "./http";
import { qs } from "./http";
import type { Page } from "./types";
import type {
  RetailChainPolicy,
  RetailPriceZone,
  RetailPriceZoneInput,
  RetailStoreChain,
  Batch,
  CatalogItem,
  Category,
  CountItemInput,
  CountLine,
  Exchange,
  ExchangeInput,
  GRN,
  GRNInput,
  HeldBill,
  InventoryItem,
  PriceList,
  PriceListInput,
  Product,
  ProductInput,
  Promotion,
  PromotionInput,
  PurchaseOrder,
  PurchaseOrderInput,
  PurchaseReturn,
  PurchaseReturnInput,
  Refund,
  RefundInput,
  ReorderSuggestion,
  RetailDailyReport,
  RetailSettings,
  Sale,
  SaleInput,
  ScanResult,
  StockAdjustment,
  StockCount,
  StockMovement,
  Transfer,
} from "./retail-types";

/** Retail module routes. Only for businesses with "retail" in `modules` (others answer 404). */
export class RetailClient {
  constructor(private request: Requester) {}

  private b = (bid: string, path: string, q?: Query) => `/businesses/${bid}/retail${path}${qs(q)}`;
  private s = (sid: string, path: string, q?: Query) => `/stores/${sid}/retail${path}${qs(q)}`;

  // Settings (any member reads them: tills need the scale label format; owners/admins change them)
  settings = (bid: string) => this.request<RetailSettings>("GET", this.b(bid, "/settings"));
  saveSettings = (bid: string, st: RetailSettings) => this.request<RetailSettings>("PUT", this.b(bid, "/settings"), st);

  // Categories
  categories = (bid: string) => this.request<Category[]>("GET", this.b(bid, "/categories"));
  createCategory = (bid: string, name: string) => this.request<Category>("POST", this.b(bid, "/categories"), { name });
  updateCategory = (bid: string, cid: string, name: string) =>
    this.request<Category>("PUT", this.b(bid, `/categories/${cid}`), { name });
  deleteCategory = (bid: string, cid: string) => this.request<void>("DELETE", this.b(bid, `/categories/${cid}`));

  // Products (business catalog). Free plan: 100 active products ("retail.active_products").
  products = (
    bid: string,
    q?: { q?: string; barcode?: string; active?: boolean; categoryId?: string; parentId?: string; limit?: number; offset?: number },
  ) => this.request<Page<Product>>("GET", this.b(bid, "/products", q));
  product = (bid: string, pid: string) => this.request<Product>("GET", this.b(bid, `/products/${pid}`));
  createProduct = (bid: string, p: ProductInput) => this.request<Product>("POST", this.b(bid, "/products"), p);
  updateProduct = (bid: string, pid: string, p: ProductInput) =>
    this.request<Product>("PUT", this.b(bid, `/products/${pid}`), p);
  deleteProduct = (bid: string, pid: string) => this.request<void>("DELETE", this.b(bid, `/products/${pid}`));

  // Chain controls (head office): what stores may change, price zones
  chainPolicy = (bid: string) => this.request<RetailChainPolicy>("GET", this.b(bid, "/chain"));
  saveChainPolicy = (bid: string, p: RetailChainPolicy) => this.request<RetailChainPolicy>("PUT", this.b(bid, "/chain"), p);
  /** The chain rules for the caller at a store (locks, price zone). Anyone working there. */
  storeChain = (sid: string) => this.request<RetailStoreChain>("GET", this.s(sid, "/chain"));
  priceZones = (bid: string) => this.request<RetailPriceZone[]>("GET", this.b(bid, "/price-zones"));
  createPriceZone = (bid: string, z: RetailPriceZoneInput) => this.request<RetailPriceZone>("POST", this.b(bid, "/price-zones"), z);
  updatePriceZone = (bid: string, id: string, z: RetailPriceZoneInput) =>
    this.request<RetailPriceZone>("PUT", this.b(bid, `/price-zones/${id}`), z);
  deletePriceZone = (bid: string, id: string) => this.request<void>("DELETE", this.b(bid, `/price-zones/${id}`));
  /** Promotions that apply at a store (every-store ones and its own). Store managers. */
  storePromotions = (sid: string) => this.request<Promotion[]>("GET", this.s(sid, "/promotions"));
  /** The store's own promotions, when the chain rules allow (403 otherwise). */
  createStorePromotion = (sid: string, p: PromotionInput) => this.request<Promotion>("POST", this.s(sid, "/promotions"), p);
  updateStorePromotion = (sid: string, id: string, p: PromotionInput) =>
    this.request<Promotion>("PUT", this.s(sid, `/promotions/${id}`), p);
  deleteStorePromotion = (sid: string, id: string) => this.request<void>("DELETE", this.s(sid, `/promotions/${id}`));

  // Promotions and price lists
  promotions = (bid: string) => this.request<Promotion[]>("GET", this.b(bid, "/promotions"));
  createPromotion = (bid: string, p: PromotionInput) => this.request<Promotion>("POST", this.b(bid, "/promotions"), p);
  updatePromotion = (bid: string, id: string, p: PromotionInput) =>
    this.request<Promotion>("PUT", this.b(bid, `/promotions/${id}`), p);
  deletePromotion = (bid: string, id: string) => this.request<void>("DELETE", this.b(bid, `/promotions/${id}`));
  priceLists = (bid: string) => this.request<PriceList[]>("GET", this.b(bid, "/price-lists"));
  createPriceList = (bid: string, l: PriceListInput) => this.request<PriceList>("POST", this.b(bid, "/price-lists"), l);
  updatePriceList = (bid: string, id: string, l: PriceListInput) =>
    this.request<PriceList>("PUT", this.b(bid, `/price-lists/${id}`), l);
  deletePriceList = (bid: string, id: string) => this.request<void>("DELETE", this.b(bid, `/price-lists/${id}`));
  /** The price list a core customer buys at (null: normal prices). */
  customerPriceList = (bid: string, customerId: string) =>
    this.request<{ priceListId: string | null }>("GET", this.b(bid, `/customers/${customerId}/price-list`));
  setCustomerPriceList = (bid: string, customerId: string, priceListId: string | null) =>
    this.request<{ priceListId: string | null }>("PUT", this.b(bid, `/customers/${customerId}/price-list`), { priceListId });

  // Register (store)
  /**
   * Active products with the store's price and stock. With updatedSince: every product whose product row, store
   * price or stock changed since then, INCLUDING inactive/deleted ones (active=false → drop it from the cache).
   * barcode matches extra (pack) barcodes too.
   */
  catalog = (sid: string, q?: { q?: string; barcode?: string; parentId?: string; updatedSince?: string; limit?: number; offset?: number }) =>
    this.request<Page<CatalogItem>>("GET", this.s(sid, "/catalog", q));
  /** What a code is: a product barcode or SKU, a pack barcode, or a weighing-scale label (404 when nothing). */
  scan = (sid: string, code: string) => this.request<ScanResult>("GET", this.s(sid, "/scan", { code }));
  createSale = (sid: string, s: SaleInput) => this.request<Sale>("POST", this.s(sid, "/sales"), s);
  /** The server's price for a cart (promotions, tax, round-off, needsApproval) without selling it. */
  quote = (sid: string, s: Omit<SaleInput, "id" | "payments"> & { id?: string; payments?: SaleInput["payments"] }) =>
    this.request<Sale>("POST", this.s(sid, "/sales/quote"), s);
  /** from/to: RFC 3339 times, or YYYY-MM-DD dates in the store's time zone (both days inclusive). */
  sales = (sid: string, q?: { from?: string; to?: string; q?: string; customerId?: string; limit?: number; offset?: number }) =>
    this.request<Page<Sale>>("GET", this.s(sid, "/sales", q));
  sale = (sid: string, id: string) => this.request<Sale>("GET", this.s(sid, `/sales/${id}`));
  refund = (sid: string, saleId: string, r: RefundInput) =>
    this.request<Refund>("POST", this.s(sid, `/sales/${saleId}/refunds`), r);
  exchange = (sid: string, e: ExchangeInput) => this.request<Exchange>("POST", this.s(sid, "/exchanges"), e);
  heldBills = (sid: string) => this.request<HeldBill[]>("GET", this.s(sid, "/held-bills"));
  holdBill = (sid: string, h: { label?: string; cart: unknown; total?: number }) =>
    this.request<HeldBill>("POST", this.s(sid, "/held-bills"), h);
  /** Takes the bill off hold and returns it (404 if another till got it first). */
  recallBill = (sid: string, id: string) => this.request<HeldBill>("POST", this.s(sid, `/held-bills/${id}/recall`));
  dailyReport = (sid: string, date?: string) =>
    this.request<RetailDailyReport>("GET", this.s(sid, "/reports/daily", { date }));

  // Inventory (store)
  inventory = (sid: string, q?: { q?: string; lowStock?: boolean; limit?: number; offset?: number }) =>
    this.request<Page<InventoryItem>>("GET", this.s(sid, "/inventory", q));
  adjustStock = (sid: string, a: StockAdjustment) => this.request<InventoryItem>("POST", this.s(sid, "/inventory/adjustments"), a);
  updateStockSettings = (sid: string, pid: string, s: { priceOverride: number | null; reorderLevel: number }) =>
    this.request<InventoryItem>("PUT", this.s(sid, `/inventory/${pid}`), s);
  movements = (sid: string, pid: string) =>
    this.request<StockMovement[]>("GET", this.s(sid, `/inventory/${pid}/movements`));
  /** Batches with stock; status near_expiry (expired included) or expired for the expiry report. */
  batches = (sid: string, q?: { productId?: string; status?: "near_expiry" | "expired" }) =>
    this.request<Batch[]>("GET", this.s(sid, "/batches", q));

  // Stock counts
  counts = (sid: string) => this.request<StockCount[]>("GET", this.s(sid, "/counts"));
  openCount = (sid: string, name?: string) => this.request<StockCount>("POST", this.s(sid, "/counts"), { name });
  count = (sid: string, id: string) => this.request<StockCount>("GET", this.s(sid, `/counts/${id}`));
  countItem = (sid: string, id: string, c: CountItemInput) =>
    this.request<CountLine>("POST", this.s(sid, `/counts/${id}/items`), c);
  applyCount = (sid: string, id: string) => this.request<StockCount>("POST", this.s(sid, `/counts/${id}/apply`));
  cancelCount = (sid: string, id: string) => this.request<StockCount>("POST", this.s(sid, `/counts/${id}/cancel`));

  // Transfers between stores
  transfers = (sid: string, direction?: "in" | "out") =>
    this.request<Transfer[]>("GET", this.s(sid, "/transfers", { direction }));
  transfer = (sid: string, id: string) => this.request<Transfer>("GET", this.s(sid, `/transfers/${id}`));
  sendTransfer = (sid: string, t: { toStoreId: string; note?: string; lines: { productId: string; quantity: number }[] }) =>
    this.request<Transfer>("POST", this.s(sid, "/transfers"), t);
  /** At the receiving store. Products left out arrived in full. */
  receiveTransfer = (sid: string, id: string, lines: { productId: string; quantity: number }[]) =>
    this.request<Transfer>("POST", this.s(sid, `/transfers/${id}/receive`), { lines });
  cancelTransfer = (sid: string, id: string) => this.request<Transfer>("POST", this.s(sid, `/transfers/${id}/cancel`));

  // Purchasing (core store permission can_purchase)
  purchaseOrders = (sid: string, status?: "open" | PurchaseOrder["status"]) =>
    this.request<PurchaseOrder[]>("GET", this.s(sid, "/purchase-orders", { status }));
  purchaseOrder = (sid: string, id: string) => this.request<PurchaseOrder>("GET", this.s(sid, `/purchase-orders/${id}`));
  createPurchaseOrder = (sid: string, o: PurchaseOrderInput) =>
    this.request<PurchaseOrder>("POST", this.s(sid, "/purchase-orders"), o);
  /** Drafts only. */
  updatePurchaseOrder = (sid: string, id: string, o: PurchaseOrderInput) =>
    this.request<PurchaseOrder>("PUT", this.s(sid, `/purchase-orders/${id}`), o);
  setPurchaseOrderStatus = (sid: string, id: string, status: "sent" | "cancelled") =>
    this.request<PurchaseOrder>("POST", this.s(sid, `/purchase-orders/${id}/status`), { status });
  grns = (sid: string, supplierId?: string) => this.request<GRN[]>("GET", this.s(sid, "/grns", { supplierId }));
  grn = (sid: string, id: string) => this.request<GRN>("GET", this.s(sid, `/grns/${id}`));
  /** Goods received with the supplier's bill: stock in, batches, product cost, the bill posted to the supplier. */
  receiveGoods = (sid: string, g: GRNInput) => this.request<GRN>("POST", this.s(sid, "/grns"), g);
  purchaseReturns = (sid: string) => this.request<PurchaseReturn[]>("GET", this.s(sid, "/purchase-returns"));
  purchaseReturn = (sid: string, id: string) => this.request<PurchaseReturn>("GET", this.s(sid, `/purchase-returns/${id}`));
  returnToSupplier = (sid: string, r: PurchaseReturnInput) =>
    this.request<PurchaseReturn>("POST", this.s(sid, "/purchase-returns"), r);
  reorder = (sid: string, q?: { days?: number; coverDays?: number }) =>
    this.request<ReorderSuggestion[]>("GET", this.s(sid, "/reorder", q));
  /** A draft purchase order from the suggestions (default: those last bought from this supplier, or never bought). */
  draftReorder = (sid: string, d: { supplierId: string; productIds?: string[]; days?: number; coverDays?: number }) =>
    this.request<PurchaseOrder>("POST", this.s(sid, "/reorder/draft"), d);
}

/** Decodes a weighing-scale EAN-13 label offline (the till's cache has the products' PLUs). */
export function decodeScaleLabel(
  code: string,
  scale: { prefixes: string[]; itemDigits: number; embeds: "weight" | "price"; decimals: number },
): { plu: string; quantity?: number; price?: number } | null {
  const c = code.trim();
  if (!/^\d{13}$/.test(c)) return null;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(c[i]) * (i % 2 === 1 ? 3 : 1);
  if ((10 - (sum % 10)) % 10 !== Number(c[12])) return null;
  if (!scale.prefixes.some((p) => c.startsWith(p))) return null;
  const d = scale.itemDigits;
  if (d < 4 || d > 6) return null;
  const plu = c.slice(2, 2 + d).replace(/^0+/, "") || "0";
  const value = Number(c.slice(2 + d, 12));
  if (!value) return null;
  if (scale.embeds === "price") return { plu, price: value };
  return { plu, quantity: value / 10 ** scale.decimals };
}
