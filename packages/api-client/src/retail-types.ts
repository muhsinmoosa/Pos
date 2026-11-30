// Retail module (supermarkets, groceries, shops): /businesses/:bid/retail/… and /stores/:sid/retail/…
import type { PaymentMethod } from "./types";

export type Unit = "each" | "kg" | "g" | "l" | "ml";
export type AdjustmentReason = "receive" | "count" | "damage" | "return" | "correction";

export interface Category {
  id: string;
  businessId: string;
  name: string;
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
  taxRateBps: number;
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
  active?: boolean;
}

/** A product as a register sees it: the store's price and stock. */
export interface CatalogItem extends Product {
  /** Price charged in this store (store override, else product price). */
  storePrice: number;
  stock: number;
}

export interface InventoryItem {
  product: Product;
  quantity: number;
  reorderLevel: number;
  priceOverride: number | null;
  updatedAt: string | null;
}

export interface StockMovement {
  id: string;
  productId: string;
  change: number;
  reason: AdjustmentReason | "sale" | "refund";
  note: string;
  saleId: string | null;
  userId: string;
  createdAt: string;
}

export interface SaleLineInput {
  productId: string;
  quantity: number;
  /** Discount on this line, minor units. */
  discount?: number;
}

export interface PaymentInput {
  method: PaymentMethod;
  amount: number;
  reference?: string;
}

export interface SaleInput {
  /**
   * Made by the client (crypto.randomUUID() on web/Electron, expo-crypto on Hermes). Sending the same id again returns
   * the first sale (HTTP 200 instead of 201), so failed sends can be retried safely.
   */
  id: string;
  lines: SaleLineInput[];
  /** Must cover `total`. Only cash may be overpaid: the server works out `change` (cash tendered − amount due). */
  payments: PaymentInput[];
  customerName?: string;
  customerPhone?: string;
  note?: string;
  /** When the sale happened at the till (for sales queued offline). Defaults to now. */
  occurredAt?: string;
}

export interface SaleLine {
  id: string;
  productId: string;
  name: string;
  sku: string;
  barcode: string;
  unit: Unit;
  quantity: number;
  unitPrice: number;
  discount: number;
  taxRateBps: number;
  tax: number;
  total: number;
  refundedQuantity: number;
}

export interface Payment {
  method: PaymentMethod;
  amount: number;
  reference: string;
}

export interface Refund {
  id: string;
  saleId: string;
  amount: number;
  tax: number;
  method: PaymentMethod;
  reason: string;
  lines: { lineId: string; quantity: number; amount: number }[];
  userId: string;
  createdAt: string;
}

export interface Sale {
  id: string;
  storeId: string;
  number: number;
  /** Store code + number, e.g. "MAIN-000123". */
  receiptNo: string;
  status: "completed" | "refunded" | "partially_refunded";
  occurredAt: string;
  createdAt: string;
  cashierId: string;
  cashierName: string;
  customerName: string;
  customerPhone: string;
  note: string;
  lines: SaleLine[];
  /** Sum of line amounts before discounts. */
  subtotal: number;
  discount: number;
  tax: number;
  /** Amount due. */
  total: number;
  paid: number;
  change: number;
  payments: Payment[];
  refunded: number;
  refunds: Refund[];
}

export interface RefundInput {
  id: string;
  lines: { lineId: string; quantity: number }[];
  method: PaymentMethod;
  reason?: string;
  /** Put the items back in stock (default true). */
  restock?: boolean;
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
  byMethod: Record<PaymentMethod, number>;
  topProducts: { productId: string; name: string; quantity: number; total: number }[];
}

