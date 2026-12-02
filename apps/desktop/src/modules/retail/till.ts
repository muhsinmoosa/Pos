import {
  ApiError,
  decodeScaleLabel,
  estimateLine,
  type BillDiscount,
  type CatalogItem,
  type ProductBarcode,
  type RetailSettings,
  type SaleLineInput,
  type TaxRate,
} from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { api, errorMessage, uuid } from "../../lib/api";
import { roundQty } from "../../lib/format";
import { readJSON, writeJSON } from "../../lib/storage";
import type { CatalogState } from "./catalog";

// What the till and the exchange dialog share: cart lines, the offline estimate, and reading scanned codes.

export interface CartLine {
  key: string;
  item: CatalogItem;
  /** Base units; the number of packs when `pack` is set. */
  quantity: number;
  /** Line discount, minor units. */
  discount: number;
  /** Sold by one of the product's pack barcodes. */
  pack?: ProductBarcode | null;
  /** A weighing-scale label as scanned: the server decodes it again, so its quantity can't be edited. */
  scanCode?: string;
  /** Price-embedded scale labels: the printed price. */
  labelPrice?: number | null;
}

/** A parent product (it has variants) isn't sold itself: the till asks which variant. */
export const isParent = (i: Pick<CatalogItem, "hasVariants" | "variantOptions">) =>
  i.hasVariants || (i.variantOptions?.length ?? 0) > 0;

/** "Size M / Red" from a variant's attributes. */
export const variantLabel = (attrs: Record<string, string> | null | undefined) =>
  Object.values(attrs ?? {}).filter(Boolean).join(" / ");

/** Price of one unit of the line as sold: a pack, or one base unit. */
export const unitPriceOf = (l: CartLine) =>
  l.pack ? l.pack.price ?? Math.round(l.pack.packSize * l.item.storePrice) : l.item.storePrice;

export const grossOf = (l: CartLine) =>
  l.labelPrice != null ? l.labelPrice : Math.round(unitPriceOf(l) * l.quantity);

/** Base units the line takes out of stock. */
export const baseQty = (l: CartLine) => roundQty(l.pack ? l.quantity * l.pack.packSize : l.quantity);

/** What the server gets for the line. */
export function lineInput(l: CartLine): SaleLineInput {
  if (l.scanCode) return { scanCode: l.scanCode, productId: l.item.id, discount: l.discount || undefined };
  return { productId: l.item.id, quantity: l.quantity, packId: l.pack?.id, discount: l.discount || undefined };
}

/** The tax rate of an item in basis points: its core rate's components, else the legacy single rate. */
export function rateBpsOf(item: CatalogItem, rates: TaxRate[] | undefined): number {
  const r = item.taxRateId ? rates?.find((x) => x.id === item.taxRateId) : undefined;
  return r ? r.components.reduce((s, c) => s + c.rateBps, 0) : item.taxRateBps;
}

export interface CartEstimate {
  lines: { gross: number; discount: number; tax: number; total: number }[];
  subtotal: number;
  /** Line discounts plus the bill discount. */
  discount: number;
  billDiscount: number;
  tax: number;
  roundOff: number;
  total: number;
}

/**
 * The till's own estimate for when the server can't quote (offline): the bill discount is spread over the lines
 * before tax, like the server does; promotions are left to the server.
 */
export function estimateCart(
  lines: CartLine[],
  o: { rates?: TaxRate[]; pricesIncludeTax: boolean; bill?: BillDiscount | null; roundTo?: number },
): CartEstimate {
  const gross = lines.map(grossOf);
  const nets = lines.map((l, i) => Math.max(0, gross[i] - l.discount));
  const sumNet = nets.reduce((a, b) => a + b, 0);
  let bill = o.bill?.amount ?? (o.bill?.percentBps ? Math.round((sumNet * o.bill.percentBps) / 10000) : 0);
  bill = Math.max(0, Math.min(bill, sumNet));
  let left = bill;
  const out = lines.map((l, i) => {
    const share = i === lines.length - 1 ? left : sumNet ? Math.round((bill * nets[i]) / sumNet) : 0;
    left -= share;
    const disc = Math.min(gross[i], l.discount + share);
    const e = estimateLine(gross[i], 1, disc, rateBpsOf(l.item, o.rates), o.pricesIncludeTax);
    return { gross: e.gross, discount: disc, tax: e.tax, total: e.total };
  });
  const t = out.reduce((a, l) => ({ s: a.s + l.gross, d: a.d + l.discount, tax: a.tax + l.tax, tot: a.tot + l.total }), {
    s: 0,
    d: 0,
    tax: 0,
    tot: 0,
  });
  const step = o.roundTo ?? 0;
  const roundOff = step > 0 ? Math.round(t.tot / step) * step - t.tot : 0;
  return { lines: out, subtotal: t.s, discount: t.d, billDiscount: bill, tax: t.tax, roundOff, total: t.tot + roundOff };
}

const setupKey = (bid: string) => `pos.retailSetup.${bid}`;

/** Retail settings (scale label format, approval threshold) and the business's tax rates, kept for offline use. */
export function useTillSetup(bid: string | undefined) {
  const q = useQuery({
    queryKey: ["retail-setup", bid],
    queryFn: async () => {
      const [settings, rates] = await Promise.all([api.retail.settings(bid!), api.taxRates(bid!)]);
      const v = { settings, rates };
      writeJSON(setupKey(bid!), v);
      return v;
    },
    enabled: !!bid,
    initialData: () => (bid ? readJSON<{ settings: RetailSettings; rates: TaxRate[] } | undefined>(setupKey(bid), undefined) : undefined),
    initialDataUpdatedAt: 0,
    staleTime: 5 * 60_000,
  });
  return { settings: q.data?.settings ?? null, rates: q.data?.rates };
}

export interface Resolved {
  item: CatalogItem;
  pack: ProductBarcode | null;
  /** Scale labels: the weight (or price ÷ unit price). */
  quantity?: number;
  labelPrice?: number | null;
  scanCode?: string;
}

/**
 * What a typed or scanned code is: a product barcode or SKU, a pack barcode, or a weighing-scale label — from the
 * cached catalog first (works offline), then the server (sid null: the cache only). Null when nothing matches.
 */
export async function resolveCode(
  code: string,
  catalog: Pick<CatalogState, "byBarcode" | "bySku" | "packs" | "byPlu">,
  settings: RetailSettings | null,
  sid: string | null,
): Promise<Resolved | null> {
  const exact = catalog.byBarcode.get(code) ?? catalog.bySku.get(code.toLowerCase());
  if (exact) return { item: exact, pack: null };
  const pack = catalog.packs.get(code);
  if (pack) return { item: pack.item, pack: pack.pack };
  const label = settings ? decodeScaleLabel(code, settings.scale) : null;
  const scaled = label && catalog.byPlu.get(label.plu);
  if (label && scaled) {
    const quantity = label.quantity ?? (scaled.storePrice ? roundQty((label.price ?? 0) / scaled.storePrice) : 0);
    return { item: scaled, pack: null, quantity, labelPrice: label.price ?? null, scanCode: code };
  }
  // Not in the cache (new since the last sync, or a code only the server knows): ask it.
  if (!sid || !/^\S+$/.test(code)) return null;
  try {
    const r = await api.retail.scan(sid, code);
    if (r.kind === "scale") return { item: r.item, pack: null, quantity: r.quantity, labelPrice: r.price, scanCode: code };
    return { item: r.item, pack: r.pack };
  } catch (e) {
    if (e instanceof ApiError && e.status !== 404) throw e;
    return null; // 404, or offline
  }
}

/** A new cart line for a resolved code (packs count packs; scale labels carry their own quantity). */
export function newLine(r: Resolved, quantity?: number): CartLine {
  return {
    key: uuid(),
    item: r.item,
    pack: r.pack,
    quantity: roundQty(r.scanCode ? r.quantity ?? 0 : quantity ?? 1),
    discount: 0,
    scanCode: r.scanCode,
    labelPrice: r.labelPrice ?? null,
  };
}

/** Store price above the printed MRP (per base unit). */
export const aboveMrp = (i: CatalogItem) => i.mrp != null && i.mrp > 0 && i.storePrice > i.mrp;

/** Errors on a sale, refund or exchange the cashier can act on, in their words. */
export function saleError(e: unknown): string {
  if (e instanceof ApiError && e.status === 409) {
    if (e.body.field === "shift") return "Open a shift first: this store takes money only in an open shift.";
    if (e.body.field === "customerId") return "That's over the customer's credit limit. Take another payment method.";
  }
  return errorMessage(e);
}
