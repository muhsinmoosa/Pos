// What a scanned or typed code is: a product barcode/SKU, a pack barcode, or a weighing-scale label.
// The cached catalog answers offline; the server's /scan is asked when the cache doesn't know the code.
import { useEffect, useState } from "react";
import { decodeScaleLabel, type CatalogItem, type ProductBarcode, type RetailSettings, type ScaleSettings } from "@pos/api-client";
import { api } from "../../api";
import { isTransient } from "../../errors";
import { getJSON, setJSON } from "../../storage";
import { findByBarcode } from "./catalogCache";

export type Found =
  | { kind: "product"; item: CatalogItem }
  | { kind: "pack"; item: CatalogItem; pack: ProductBarcode }
  | { kind: "scale"; item: CatalogItem; code: string; quantity?: number; price?: number };

/** A parent product isn't sold itself: picking it asks for one of its variants. */
export const isParent = (i: Pick<CatalogItem, "hasVariants" | "variantOptions">) => i.hasVariants || (i.variantOptions?.length ?? 0) > 0;

export const variantsOf = (items: CatalogItem[], parentId: string) => items.filter((i) => i.parentId === parentId);

export const attributesText = (a: Record<string, string> | undefined) =>
  Object.entries(a ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");

/** Looks a code up in the cached catalog only. */
export function findInCache(items: CatalogItem[], code: string, scale: ScaleSettings | null): Found | null {
  const c = code.trim();
  if (!c) return null;
  const item = findByBarcode(items, c);
  if (item) return { kind: "product", item };
  for (const i of items) {
    const b = i.barcodes?.find((x) => x.barcode === c);
    if (b) return b.packSize > 1 ? { kind: "pack", item: i, pack: b } : { kind: "product", item: i };
  }
  if (scale) {
    const d = decodeScaleLabel(c, scale);
    if (d) {
      const byPlu = items.find((i) => i.plu && i.plu.replace(/^0+/, "") === d.plu);
      if (byPlu) return { kind: "scale", item: byPlu, code: c, quantity: d.quantity, price: d.price };
    }
  }
  return null;
}

/** Cache first, then the server (null when nothing matches or we're offline and the cache doesn't know it). */
export async function lookupCode(storeId: string, items: CatalogItem[], code: string, scale: ScaleSettings | null): Promise<Found | null> {
  const cached = findInCache(items, code, scale);
  if (cached) return cached;
  try {
    const r = await api.retail.scan(storeId, code.trim());
    if (r.kind === "pack" && r.pack) return { kind: "pack", item: r.item, pack: r.pack };
    if (r.kind === "scale") return { kind: "scale", item: r.item, code: code.trim(), quantity: r.price == null ? r.quantity : undefined, price: r.price ?? undefined };
    return { kind: "product", item: r.item };
  } catch {
    // 404 (unknown code) or offline: only the cache could have answered.
    return null;
  }
}

const settingsKey = (bid: string) => `pos.retail.settings.${bid}`;

/** The business's retail settings (scale label format, expiry policy), cached for offline tills. */
export function useRetailSettings(bid: string): RetailSettings | null {
  const [st, setSt] = useState<RetailSettings | null>(null);
  useEffect(() => {
    let live = true;
    getJSON<RetailSettings>(settingsKey(bid)).then((c) => live && c && setSt((x) => x ?? c));
    api.retail.settings(bid).then(
      (s) => {
        if (!live) return;
        setSt(s);
        setJSON(settingsKey(bid), s);
      },
      (e) => {
        if (!isTransient(e)) console.warn("retail settings", e);
      },
    );
    return () => {
      live = false;
    };
  }, [bid]);
  return st;
}
