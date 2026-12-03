// Retail module (supermarkets, groceries, shops): /businesses/:bid/retail/… and /stores/:sid/retail/…
import type { EInvoice, PaymentMethod, TaxAmount } from "./types";

export type Unit = "each" | "kg" | "g" | "l" | "ml";
export type AdjustmentReason = "receive" | "count" | "damage" | "expired" | "return" | "correction";
/** Money in a retail sale: the core methods, plus "exchange" (items returned in an exchange paying for the new sale). */
export type RetailPaymentMethod = PaymentMethod | "exchange";

export interface Category {
  id: string;
  businessId: string;
  name: string;
}

/** An extra barcode of a product; with packSize > 1 it is a pack (a case of 12), optionally with its own price. */
export interface ProductBarcode {
  id: string;
  barcode: string;
  label: string;
  packSize: number;
  /** The pack's price; null = packSize × the unit price. */
  price: number | null;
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
  /** Legacy single rate, used when no taxRateId is chosen. */
  taxRateBps: number;
  /** A core tax rate (GST 18%, VAT 20%…). */
  taxRateId: string | null;
  /** HSN / SAC, or another country's goods code. */
  taxCode: string;
  /** Printed maximum retail price. */
  mrp: number | null;
  /** price > mrp: warn whoever set it. */
  aboveMrp: boolean;
  /** Item code on weighing-scale labels. */
  plu: string;
  trackBatches: boolean;
  /** Set on a variant: its parent. */
  parentId: string | null;
  /** Set on a parent: the attribute names its variants have ("Size", "Colour"). A parent isn't sold itself. */
  variantOptions: string[];
  /** A variant's values: { Size: "M", Colour: "Red" }. */
  attributes: Record<string, string>;
  hasVariants: boolean;
  barcodes: ProductBarcode[];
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
  taxRateId?: string | null;
  taxCode?: string;
  mrp?: number | null;
  plu?: string;
  trackBatches?: boolean;
  parentId?: string | null;
  variantOptions?: string[];
  attributes?: Record<string, string>;
  /** Replaces all extra barcodes. */
  barcodes?: { barcode: string; label?: string; packSize?: number; price?: number | null }[];
  active?: boolean;
}

/** A product as a register sees it: the store's price and stock. */
export interface CatalogItem extends Product {
  /** Price charged in this store (store override, else product price). */
  storePrice: number;
  stock: number;
  /** Batch-tracked products: the earliest expiry of unexpired stock, and how much has expired. */
  nextExpiry: string | null;
  expiredStock: number;
}

/** What a scanned code stands for (GET /stores/:sid/retail/scan?code=). */
export interface ScanResult {
  kind: "product" | "pack" | "scale";
  item: CatalogItem;
  pack: ProductBarcode | null;
  /** Base units the scan stands for: 1, the pack size, or the weight on a scale label. */
  quantity: number;
  /** Price-embedded scale labels: the printed price. */
  price: number | null;
}

/** Weighing-scale EAN-13 labels: prefix (2 digits), PLU (itemDigits), weight or price, check digit. */
export interface ScaleSettings {
  prefixes: string[];
  itemDigits: number;
  embeds: "weight" | "price";
  /** Weight decimals on the label (3: 01250 = 1.250 kg). Prices are in minor units. */
  decimals: number;
}

export interface RetailSettings {
  /** Manual discounts above this share of the bill (basis points) need a manager's PIN; 10000 = never. */
  discountApprovalBps: number;
  scale: ScaleSettings;
  nearExpiryDays: number;
  /** Selling stock whose batch has expired. */
  expiredPolicy: "block" | "warn";
}

export interface InventoryItem {
  product: Product;
  quantity: number;
  reorderLevel: number;
  priceOverride: number | null;
  /** The store's price zone price, or null (no zone, or not priced there). */
  zonePrice: number | null;
  updatedAt: string | null;
  nextExpiry: string | null;
}

export interface StockMovement {
  id: string;
  productId: string;
  change: number;
  reason: AdjustmentReason | "sale" | "refund" | "purchase" | "purchase_return" | "transfer_out" | "transfer_in";
  note: string;
  saleId: string | null;
  refType: string;
  refId: string | null;
  batchId: string | null;
  userId: string;
  createdAt: string;
}

export interface StockAdjustment {
  productId: string;
  change?: number;
  setTo?: number;
  reason: AdjustmentReason;
  note?: string;
  /** Batch-tracked products: stock received goes to this batch number/expiry; stock out comes from batchId. */
  batchId?: string;
  batchNo?: string;
  expiresOn?: string | null;
}

export interface Batch {
  id: string;
  productId: string;
  productName: string;
  batchNo: string;
  expiresOn: string | null;
  quantity: number;
  cost: number;
  value: number;
  status: "ok" | "near_expiry" | "expired";
  daysLeft: number | null;
}

// Sales --------------------------------------------------------------------------------------------------------

export interface SaleLineInput {
  /** Not needed with scanCode. */
  productId?: string;
  /** Base units; packs when packId is set; ignored for scale labels. */
  quantity?: number;
  /** One of the product's extra barcodes (a pack). */
  packId?: string;
  /** A weighing-scale label (or any barcode): the server reads the product and weight/price from it. */
  scanCode?: string;
  /** Discount on this line, minor units. */
  discount?: number;
}

export interface PaymentInput {
  /** "points" needs the sale's customer; "voucher" needs voucherCode. */
  method: PaymentMethod;
  amount: number;
  reference?: string;
  voucherCode?: string;
  /** card / upi taken on a terminal or dynamic QR (core TakePayment): the succeeded payment intent. */
  intentId?: string;
}

/** Off the whole bill: an amount or a percent (basis points), spread over the lines before tax. */
export interface BillDiscount {
  amount?: number;
  percentBps?: number;
}

export interface SaleInput {
  /**
   * Made by the client (crypto.randomUUID() on web/Electron, expo-crypto on Hermes). Sending the same id again returns
   * the first sale (HTTP 200 instead of 201), so failed sends can be retried safely.
   */
  id: string;
  lines: SaleLineInput[];
  /**
   * Must cover `total`. Only cash may be overpaid: the server works out `change` (cash tendered − amount due).
   * "account" needs customerId and the customer's credit to cover it.
   */
  payments: PaymentInput[];
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  note?: string;
  /** When the sale happened at the till (for sales queued offline). Defaults to now. */
  occurredAt?: string;
  billDiscount?: BillDiscount;
  couponCodes?: string[];
  /** A manager's PIN when the discounts are above the business's threshold (409 field approvalPin otherwise). */
  approvalPin?: string;
  /** The held bill this sale finishes (it is deleted with the sale). */
  heldBillId?: string;
}

export interface AppliedPromotion {
  id: string;
  name: string;
  amount: number;
}

export interface SaleLine {
  id: string;
  productId: string;
  name: string;
  sku: string;
  barcode: string;
  unit: Unit;
  attributes: Record<string, string>;
  /** Base units. */
  quantity: number;
  unitPrice: number;
  /** Packs sold on this line. */
  pack: { label: string; size: number; count: number; price: number } | null;
  mrp: number | null;
  /** Before any discount. */
  gross: number;
  promoDiscount: number;
  promotions: AppliedPromotion[];
  /** Typed at the till for this line. */
  discount: number;
  /** This line's share of the bill discount. */
  billDiscount: number;
  taxRateBps: number;
  taxRateId: string | null;
  taxRateName: string;
  taxCode: string;
  taxable: number;
  tax: number;
  components: TaxAmount[];
  total: number;
  refundedQuantity: number;
}

export interface Payment {
  method: RetailPaymentMethod;
  amount: number;
  reference: string;
  voucherCode: string;
  intentId: string;
}

export interface Refund {
  id: string;
  saleId: string;
  number: number;
  /** e.g. "MAIN-R000004". */
  creditNoteNo: string;
  /** Round-off included. */
  amount: number;
  taxable: number;
  tax: number;
  roundOff: number;
  /** Exchanges: the part put toward the new sale. */
  credited: number;
  method: RetailPaymentMethod;
  /** Refunds to a voucher or as store credit: the code to print. */
  voucherCode: string;
  reason: string;
  lines: { lineId: string; quantity: number; taxable: number; tax: number; amount: number }[];
  userId: string;
  approvedBy: string | null;
  createdAt: string;
}

/** Who sold, as printed on the invoice that day. */
export interface SellerInfo {
  name: string;
  legalName: string;
  taxId: string;
  taxIdLabel: string;
  region: string;
  address: string;
  foodLicence: string;
  storeName: string;
  storeCode: string;
  currency: string;
  pricesIncludeTax: boolean;
}

export interface Sale {
  id: string;
  storeId: string;
  number: number;
  /** Store code + number, e.g. "MAIN-000123". */
  receiptNo: string;
  status: "completed" | "refunded" | "partially_refunded" | "quote";
  occurredAt: string;
  createdAt: string;
  cashierId: string;
  cashierName: string;
  customerId: string | null;
  customerName: string;
  customerPhone: string;
  /** Set → a B2B invoice. */
  customerTaxId: string;
  /** Buyer's region, else the seller's. */
  placeOfSupply: string;
  interRegion: boolean;
  /** Null for sales made before invoices carried it. */
  seller: SellerInfo | null;
  note: string;
  lines: SaleLine[];
  /** Sum of line amounts before discounts. */
  subtotal: number;
  promoDiscount: number;
  billDiscount: number;
  /** Every discount: promotions, lines and the bill. */
  discount: number;
  tax: number;
  /** By component and rate (CGST 9%, SGST 9%… or IGST, VAT). */
  taxSummary: TaxAmount[];
  roundOff: number;
  /** Amount due, round-off included. */
  total: number;
  paid: number;
  change: number;
  payments: Payment[];
  couponCodes: string[];
  approvedBy: string | null;
  /** Exchanges: the sale whose items came back. */
  exchangeOf: string | null;
  /** Loyalty points the customer earned on it. */
  pointsEarned: number;
  /** When e-invoicing is on: print irn, ackNo and signedQr (as a QR code). */
  einvoice?: EInvoice | null;
  refunded: number;
  refunds: Refund[];
  /** Quotes only: the discounts need a manager's PIN. */
  needsApproval?: boolean;
}

export interface RefundInput {
  id: string;
  lines: { lineId: string; quantity: number }[];
  /**
   * "account" takes it off what the customer owes, "points" gives points back, "voucher" puts it back on the voucher
   * the sale was paid with (sales with a customer / paid that way).
   */
  method: PaymentMethod;
  /** Give it back as store credit (a new voucher code, in the refund's voucherCode) instead of money. */
  storeCredit?: boolean;
  /** Store credit validity in days; 0 = no expiry. */
  storeCreditDays?: number;
  reason?: string;
  /** Put the items back in stock (default true). */
  restock?: boolean;
  /** A manager's PIN when the caller may not refund. */
  approvalPin?: string;
}

/** Return items of a sale and sell new ones: the return pays for the new sale; the difference is paid or given back. */
export interface ExchangeInput {
  saleId: string;
  /** method = how any difference owed to the customer is given back. */
  return: RefundInput;
  /** payments may be empty when the return covers it. */
  sale: SaleInput;
  approvalPin?: string;
}

export interface Exchange {
  refund: Refund;
  sale: Sale;
  /** > 0: the customer paid this more; < 0: they got this back. */
  net: number;
}

export interface HeldBill {
  id: string;
  storeId: string;
  label: string;
  /** The SaleInput-like cart the till held (kept as the till wrote it). */
  cart: unknown;
  total: number;
  heldBy: string;
  heldByName: string;
  createdAt: string;
}

export interface RetailDailyReport {
  date: string; // YYYY-MM-DD in the store's timezone
  salesCount: number;
  itemsSold: number;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  refunds: number;
  net: number;
  byMethod: Partial<Record<RetailPaymentMethod, number>>;
  topProducts: { productId: string; name: string; quantity: number; total: number }[];
}

// Promotions and price lists --------------------------------------------------------------------------------------

export type PromotionKind = "buy_x_get_y" | "slab" | "discount" | "bundle";

export interface PromotionParams {
  /** buy_x_get_y: buy buyQty, get getQty at getPercentBps off (10000 = free), cheapest units first. */
  buyQty?: number;
  getQty?: number;
  getPercentBps?: number;
  /** slab: the highest slab reached by the qualifying quantity applies to each unit. */
  slabs?: { minQty: number; percentBps?: number; amount?: number }[];
  /** discount: a percent, or an amount off each unit. */
  percentBps?: number;
  amount?: number;
  /** bundle: these together for price. */
  items?: { productId: string; qty: number }[];
  price?: number;
}

export interface Promotion {
  id: string;
  name: string;
  kind: PromotionKind;
  params: PromotionParams;
  /** Empty both = every product (not for bundles). */
  productIds: string[];
  categoryIds: string[];
  startsOn: string | null;
  endsOn: string | null;
  /** 0 Sunday … 6 Saturday; empty = every day. */
  days: number[];
  /** "HH:MM" local time. */
  startTime: string | null;
  endTime: string | null;
  /** Set: only with this coupon code. */
  couponCode: string;
  active: boolean;
  /** Only at this store (null: every store). Store-run promotions always have it. */
  storeId: string | null;
  createdAt: string;
}

export type PromotionInput = Omit<Promotion, "id" | "createdAt" | "storeId"> & { storeId?: string | null };

export interface PriceList {
  id: string;
  name: string;
  items: { productId: string; name: string; price: number }[];
}

export interface PriceListInput {
  name: string;
  items: { productId: string; price: number }[];
}

// Stock counts and transfers ----------------------------------------------------------------------------------------

export interface CountLine {
  productId: string;
  name: string;
  unit: Unit;
  expected: number;
  counted: number;
  variance: number;
  varianceValue: number;
  updatedAt: string;
}

export interface StockCount {
  id: string;
  storeId: string;
  number: number;
  name: string;
  status: "open" | "applied" | "cancelled";
  createdBy: string;
  createdAt: string;
  appliedAt: string | null;
  linesCounted: number;
  varianceValue: number;
  /** On GET counts/:id (the variance report). */
  lines?: CountLine[];
}

export interface CountItemInput {
  /** A scanned code (packs count as their size, scale labels as their weight) … */
  code?: string;
  /** … or a product. */
  productId?: string;
  /** Default 1 (× the pack size). */
  quantity?: number;
  /** Replace the counted quantity instead of adding to it. */
  set?: boolean;
}

export interface TransferLine {
  productId: string;
  name: string;
  unit: Unit;
  sent: number;
  received: number | null;
  discrepancy: number;
  unitCost: number;
}

export interface Transfer {
  id: string;
  number: number;
  transferNo: string;
  fromStoreId: string;
  fromStore: string;
  toStoreId: string;
  toStore: string;
  status: "in_transit" | "received" | "cancelled";
  note: string;
  sentBy: string;
  sentAt: string;
  receivedBy: string | null;
  receivedAt: string | null;
  lineCount: number;
  /** Received with less (or more) than was sent. */
  short: boolean;
  /** Empty in lists. */
  lines: TransferLine[];
}

// Purchasing ------------------------------------------------------------------------------------------------------

export type POStatus = "draft" | "sent" | "partly_received" | "received" | "cancelled";

export interface PurchaseOrder {
  id: string;
  storeId: string;
  number: number;
  poNo: string;
  supplierId: string;
  supplierName: string;
  status: POStatus;
  expectedOn: string | null;
  note: string;
  /** At the ordered cost, before tax. */
  total: number;
  createdBy: string;
  createdAt: string;
  lines: { productId: string; name: string; unit: Unit; quantity: number; cost: number; received: number }[];
}

export interface PurchaseOrderInput {
  supplierId: string;
  expectedOn?: string | null;
  note?: string;
  status?: "draft" | "sent";
  /** cost default: the product's cost. */
  lines: { productId: string; quantity: number; cost?: number }[];
}

export interface GRNLine {
  id: string;
  productId: string;
  name: string;
  unit: Unit;
  quantity: number;
  free: number;
  cost: number;
  taxable: number;
  tax: number;
  components: TaxAmount[];
  /** Per unit received: taxable value plus its share of charges, over billed + free units. */
  landedCost: number;
  batchId: string | null;
  batchNo: string;
  expiresOn: string | null;
  returned: number;
}

export interface GRN {
  id: string;
  storeId: string;
  number: number;
  grnNo: string;
  supplierId: string;
  supplierName: string;
  poId: string | null;
  billNo: string;
  billDate: string | null;
  note: string;
  subtotal: number;
  tax: number;
  charges: number;
  /** Posted to what we owe the supplier. */
  total: number;
  returned: number;
  createdBy: string;
  createdAt: string;
  lines: GRNLine[];
}

export interface GRNInput {
  supplierId: string;
  poId?: string;
  billNo?: string;
  billDate?: string | null;
  note?: string;
  /** Freight etc., spread over the lines' landed cost. */
  charges?: number;
  lines: {
    productId: string;
    quantity: number;
    free?: number;
    /** Per unit billed, before tax. */
    cost: number;
    taxRateId?: string;
    batchNo?: string;
    expiresOn?: string | null;
  }[];
}

export interface PurchaseReturn {
  id: string;
  storeId: string;
  number: number;
  debitNoteNo: string;
  supplierId: string;
  supplierName: string;
  grnId: string | null;
  reason: string;
  taxable: number;
  tax: number;
  total: number;
  createdBy: string;
  createdAt: string;
  lines: { productId: string; name: string; quantity: number; cost: number; taxable: number; tax: number }[];
}

export interface PurchaseReturnInput {
  supplierId: string;
  /** When set, lines name its lines (grnLineId) and their cost and tax are used. */
  grnId?: string;
  reason?: string;
  lines: { productId?: string; grnLineId?: string; quantity: number; cost?: number }[];
}

export interface ReorderSuggestion {
  productId: string;
  name: string;
  unit: Unit;
  stock: number;
  reorderLevel: number;
  onOrder: number;
  sold: number;
  perDay: number;
  suggested: number;
  cost: number;
  supplierId: string | null;
  supplierName: string | null;
}

// ---- Chain controls (head office) ----

/** What store managers may change themselves. Head office (business owner/admin) is not bound by it. */
export interface RetailChainPolicy {
  /** Stores set their own (store) price. */
  storePrices: boolean;
  /** Stores run promotions for themselves (head office's apply everywhere regardless). */
  storePromotions: boolean;
}

/** The chain rules as they apply to the caller at one store. */
export interface RetailStoreChain extends RetailChainPolicy {
  headOffice: boolean;
  pricesLocked: boolean;
  promotionsLocked: boolean;
  zoneId: string | null;
  zoneName: string;
}

/** A named price list for a group of stores: till price = customer price list, store price, zone price, product price. */
export interface RetailPriceZone {
  id: string;
  name: string;
  storeIds: string[];
  prices: { productId: string; name: string; price: number }[];
}

export interface RetailPriceZoneInput {
  name: string;
  storeIds: string[];
  prices: { productId: string; price: number }[];
}
