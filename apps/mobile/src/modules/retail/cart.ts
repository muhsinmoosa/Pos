import {
  estimateLine,
  roundHalfAway,
  type BillDiscount,
  type CatalogItem,
  type Customer,
  type PaymentInput,
  type ProductBarcode,
  type SaleLineInput,
} from "@pos/api-client";
import { roundQty } from "../../format";

export interface CartLine {
  /** Unique in the cart: the product, the product's pack, or one scale label. */
  key: string;
  item: CatalogItem;
  /** Base units; packs: how many packs; scale labels: the weight on the label (fixed). */
  quantity: number;
  /** Minor units off this line. */
  discount: number;
  /** Sold as this pack (an extra barcode with packSize > 1). */
  pack?: ProductBarcode;
  /** A weighing-scale label: sent as scanCode, the server reads product and weight/price from it. */
  scanCode?: string;
  /** Price-embedded scale labels: the printed price. */
  labelPrice?: number;
}

export interface CartTotals {
  subtotal: number;
  discount: number;
  billDiscount: number;
  tax: number;
  roundOff: number;
  total: number;
  items: number;
}

/** Price of one unit of the line: the pack's price for packs, else the store price. */
export function unitPrice(l: Pick<CartLine, "item" | "pack">): number {
  if (l.pack) return l.pack.price ?? roundHalfAway(l.pack.packSize * l.item.storePrice);
  return l.item.storePrice;
}

export function lineEstimate(l: CartLine, pricesIncludeTax: boolean) {
  if (l.labelPrice != null) return estimateLine(l.labelPrice, 1, l.discount, l.item.taxRateBps, pricesIncludeTax);
  return estimateLine(unitPrice(l), l.quantity, l.discount, l.item.taxRateBps, pricesIncludeTax);
}

/** The bill discount in minor units for an amount after line discounts. */
export function billDiscountAmount(bd: BillDiscount | null | undefined, net: number): number {
  if (!bd || net <= 0) return 0;
  const d = bd.percentBps != null ? roundHalfAway((net * bd.percentBps) / 10000) : (bd.amount ?? 0);
  return Math.max(0, Math.min(net, d));
}

/**
 * The till's estimate (offline, or until the server's quote arrives): line discounts, the bill discount spread
 * before tax, and the business's rounding. The server's numbers win.
 */
export function cartTotals(lines: CartLine[], pricesIncludeTax: boolean, bd?: BillDiscount | null, roundTo = 0): CartTotals {
  let gross = 0;
  let lineDisc = 0;
  let tax = 0;
  let items = 0;
  for (const l of lines) {
    const e = lineEstimate(l, pricesIncludeTax);
    gross += e.gross;
    lineDisc += l.discount;
    tax += e.tax;
    items += l.item.unit === "each" && !l.scanCode ? l.quantity * (l.pack?.packSize ?? 1) : 1;
  }
  const net = gross - lineDisc;
  const billDiscount = billDiscountAmount(bd, net);
  if (net > 0 && billDiscount) tax = roundHalfAway((tax * (net - billDiscount)) / net);
  const exact = pricesIncludeTax ? net - billDiscount : net - billDiscount + tax;
  const total = roundTo > 0 ? roundHalfAway(exact / roundTo) * roundTo : exact;
  return { subtotal: gross, discount: lineDisc + billDiscount, billDiscount, tax, roundOff: total - exact, total, items };
}

let scanSeq = 0;

export function addItem(lines: CartLine[], item: CatalogItem, qty = 1, pack?: ProductBarcode): CartLine[] {
  const key = pack ? `${item.id}#${pack.id}` : item.id;
  const i = lines.findIndex((l) => l.key === key);
  if (i >= 0) {
    const next = [...lines];
    next[i] = { ...next[i], quantity: roundQty(next[i].quantity + qty) };
    return next;
  }
  return [...lines, { key, item, quantity: qty, discount: 0, ...(pack ? { pack } : {}) }];
}

/** Each scale label is its own line (two packets of cheese are two labels). */
export function addScaleLabel(lines: CartLine[], item: CatalogItem, code: string, weight?: number, price?: number): CartLine[] {
  const quantity = weight ?? (price != null && item.storePrice > 0 ? roundQty(price / item.storePrice) : 1);
  return [...lines, { key: `scan:${code}:${++scanSeq}`, item, quantity, discount: 0, scanCode: code, ...(price != null ? { labelPrice: price } : {}) }];
}

export function setQty(lines: CartLine[], key: string, qty: number): CartLine[] {
  const q = roundQty(qty);
  if (q <= 0) return lines.filter((l) => l.key !== key);
  return lines.map((l) => (l.key === key && !l.scanCode ? { ...l, quantity: q } : l));
}

export const removeLine = (lines: CartLine[], key: string) => lines.filter((l) => l.key !== key);

export function setDiscount(lines: CartLine[], key: string, discount: number): CartLine[] {
  return lines.map((l) => (l.key === key ? { ...l, discount: Math.max(0, Math.round(discount)) } : l));
}

/** The sale's lines: packs by packId, scale labels by scanCode. */
export function toSaleLines(lines: CartLine[]): SaleLineInput[] {
  return lines.map((l) => {
    const d = l.discount ? { discount: l.discount } : {};
    if (l.scanCode) return { scanCode: l.scanCode, ...d };
    if (l.pack) return { productId: l.item.id, packId: l.pack.id, quantity: l.quantity, ...d };
    return { productId: l.item.id, quantity: l.quantity, ...d };
  });
}

export function paid(payments: PaymentInput[]) {
  return payments.reduce((a, p) => a + p.amount, 0);
}

/**
 * What a held bill keeps (server-side, per store). Same shape as the desktop till's cart, so a bill held on one can be
 * recalled on the other: the lines as the till has them, the customer, bill discount and coupons.
 */
export interface HeldCart {
  lines: CartLine[];
  customer: Customer | null;
  bill: BillDiscount | null;
  coupons: string[];
  heldBillId?: string | null;
}

/** Reads a held cart (older tills held just the lines). Items get today's price and stock from the catalog. */
export function fromHeldCart(v: unknown, catalog: CatalogItem[]): HeldCart {
  const raw: Partial<HeldCart> = Array.isArray(v) ? { lines: v as CartLine[] } : v && typeof v === "object" ? (v as Partial<HeldCart>) : {};
  const byId = new Map(catalog.map((i) => [i.id, i]));
  const lines = (Array.isArray(raw.lines) ? raw.lines : [])
    .filter((l) => l && l.item && typeof l.quantity === "number")
    .map((l) => ({
      key: l.key || (l.scanCode ? `scan:${l.scanCode}:${++scanSeq}` : l.pack ? `${l.item.id}#${l.pack.id}` : l.item.id),
      item: byId.get(l.item.id) ?? l.item,
      quantity: l.quantity,
      discount: l.discount ?? 0,
      ...(l.pack ? { pack: l.pack } : {}),
      ...(l.scanCode ? { scanCode: l.scanCode } : {}),
      ...(l.labelPrice != null ? { labelPrice: l.labelPrice } : {}),
    }));
  return { lines, customer: raw.customer ?? null, bill: raw.bill ?? null, coupons: Array.isArray(raw.coupons) ? raw.coupons : [] };
}
