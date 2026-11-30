import { estimateLine, type CatalogItem, type PaymentInput } from "@pos/api-client";
import { roundQty } from "../../format";

export interface CartLine {
  item: CatalogItem;
  quantity: number;
  /** Minor units off this line. */
  discount: number;
}

export interface CartTotals {
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  items: number;
}

export function lineEstimate(l: CartLine, pricesIncludeTax: boolean) {
  return estimateLine(l.item.storePrice, l.quantity, l.discount, l.item.taxRateBps, pricesIncludeTax);
}

export function cartTotals(lines: CartLine[], pricesIncludeTax: boolean): CartTotals {
  const t: CartTotals = { subtotal: 0, discount: 0, tax: 0, total: 0, items: 0 };
  for (const l of lines) {
    const e = lineEstimate(l, pricesIncludeTax);
    t.subtotal += e.gross;
    t.discount += l.discount;
    t.tax += e.tax;
    t.total += e.total;
    t.items += l.item.unit === "each" ? l.quantity : 1;
  }
  return t;
}

export function addItem(lines: CartLine[], item: CatalogItem, qty = 1): CartLine[] {
  const i = lines.findIndex((l) => l.item.id === item.id);
  if (i >= 0) {
    const next = [...lines];
    next[i] = { ...next[i], quantity: roundQty(next[i].quantity + qty) };
    return next;
  }
  return [...lines, { item, quantity: qty, discount: 0 }];
}

export function setQty(lines: CartLine[], id: string, qty: number): CartLine[] {
  const q = roundQty(qty);
  if (q <= 0) return lines.filter((l) => l.item.id !== id);
  return lines.map((l) => (l.item.id === id ? { ...l, quantity: q } : l));
}

export function setDiscount(lines: CartLine[], id: string, discount: number): CartLine[] {
  return lines.map((l) => (l.item.id === id ? { ...l, discount: Math.max(0, Math.round(discount)) } : l));
}

export function paid(payments: PaymentInput[]) {
  return payments.reduce((a, p) => a + p.amount, 0);
}
