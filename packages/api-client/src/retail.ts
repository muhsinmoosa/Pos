import type { Query, Requester } from "./http";
import { qs } from "./http";
import type { Page } from "./types";
import type {
  AdjustmentReason,
  CatalogItem,
  Category,
  InventoryItem,
  Product,
  ProductInput,
  Refund,
  RefundInput,
  RetailDailyReport,
  Sale,
  SaleInput,
  StockMovement,
} from "./retail-types";

/** Retail module routes. Only for businesses with "retail" in `modules` (others answer 404). */
export class RetailClient {
  constructor(private request: Requester) {}

  private b = (bid: string, path: string, q?: Query) => `/businesses/${bid}/retail${path}${qs(q)}`;
  private s = (sid: string, path: string, q?: Query) => `/stores/${sid}/retail${path}${qs(q)}`;

  // Categories
  categories = (bid: string) => this.request<Category[]>("GET", this.b(bid, "/categories"));
  createCategory = (bid: string, name: string) => this.request<Category>("POST", this.b(bid, "/categories"), { name });
  updateCategory = (bid: string, cid: string, name: string) =>
    this.request<Category>("PUT", this.b(bid, `/categories/${cid}`), { name });
  deleteCategory = (bid: string, cid: string) => this.request<void>("DELETE", this.b(bid, `/categories/${cid}`));

  // Products (business catalog). Free plan: 100 active products ("retail.active_products").
  products = (
    bid: string,
    q?: { q?: string; barcode?: string; active?: boolean; categoryId?: string; limit?: number; offset?: number },
  ) => this.request<Page<Product>>("GET", this.b(bid, "/products", q));
  product = (bid: string, pid: string) => this.request<Product>("GET", this.b(bid, `/products/${pid}`));
  createProduct = (bid: string, p: ProductInput) => this.request<Product>("POST", this.b(bid, "/products"), p);
  updateProduct = (bid: string, pid: string, p: ProductInput) =>
    this.request<Product>("PUT", this.b(bid, `/products/${pid}`), p);
  deleteProduct = (bid: string, pid: string) => this.request<void>("DELETE", this.b(bid, `/products/${pid}`));

  // Register (store)
  /**
   * Active products with the store's price and stock. With updatedSince: every product whose product row, store
   * price or stock changed since then, INCLUDING inactive/deleted ones (active=false → drop it from the cache).
   */
  catalog = (sid: string, q?: { q?: string; barcode?: string; updatedSince?: string; limit?: number; offset?: number }) =>
    this.request<Page<CatalogItem>>("GET", this.s(sid, "/catalog", q));
  createSale = (sid: string, s: SaleInput) => this.request<Sale>("POST", this.s(sid, "/sales"), s);
  /** from/to: RFC 3339 times, or YYYY-MM-DD dates in the store's time zone (both days inclusive). */
  sales = (sid: string, q?: { from?: string; to?: string; q?: string; limit?: number; offset?: number }) =>
    this.request<Page<Sale>>("GET", this.s(sid, "/sales", q));
  sale = (sid: string, id: string) => this.request<Sale>("GET", this.s(sid, `/sales/${id}`));
  refund = (sid: string, saleId: string, r: RefundInput) =>
    this.request<Refund>("POST", this.s(sid, `/sales/${saleId}/refunds`), r);
  dailyReport = (sid: string, date?: string) =>
    this.request<RetailDailyReport>("GET", this.s(sid, "/reports/daily", { date }));

  // Inventory (store)
  inventory = (sid: string, q?: { q?: string; lowStock?: boolean; limit?: number; offset?: number }) =>
    this.request<Page<InventoryItem>>("GET", this.s(sid, "/inventory", q));
  adjustStock = (
    sid: string,
    a: { productId: string; change?: number; setTo?: number; reason: AdjustmentReason; note?: string },
  ) => this.request<InventoryItem>("POST", this.s(sid, "/inventory/adjustments"), a);
  updateStockSettings = (sid: string, pid: string, s: { priceOverride: number | null; reorderLevel: number }) =>
    this.request<InventoryItem>("PUT", this.s(sid, `/inventory/${pid}`), s);
  movements = (sid: string, pid: string) =>
    this.request<StockMovement[]>("GET", this.s(sid, `/inventory/${pid}/movements`));
}
