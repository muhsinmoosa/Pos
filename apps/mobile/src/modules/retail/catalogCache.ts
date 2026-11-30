// Offline copy of the store's register catalog (active products with store price + stock).
import type { CatalogItem } from "@pos/api-client";
import { api } from "../../api";
import { getJSON, keys, setJSON } from "../../storage";

interface CachedCatalog {
  syncedAt: string;
  items: CatalogItem[];
}

const PAGE = 500;

export async function loadCachedCatalog(storeId: string): Promise<CachedCatalog | null> {
  return getJSON<CachedCatalog>(keys.catalog(storeId));
}

/** Full download (paged). A full refresh also drops products that were deactivated. */
export async function syncCatalog(storeId: string): Promise<CachedCatalog> {
  const startedAt = new Date().toISOString();
  const items: CatalogItem[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await api.retail.catalog(storeId, { limit: PAGE, offset });
    items.push(...page.items);
    if (page.items.length < PAGE || items.length >= page.total) break;
  }
  const cached = { syncedAt: startedAt, items };
  await setJSON(keys.catalog(storeId), cached);
  return cached;
}

export function findByBarcode(items: CatalogItem[], code: string): CatalogItem | undefined {
  const c = code.trim();
  if (!c) return undefined;
  return (
    items.find((i) => i.barcode === c) ??
    // UPC-A scanned as EAN-13 (leading 0) and vice versa.
    items.find((i) => i.barcode && (i.barcode === `0${c}` || `0${i.barcode}` === c)) ??
    items.find((i) => i.sku === c)
  );
}

export function searchCatalog(items: CatalogItem[], q: string, limit = 50): CatalogItem[] {
  const s = q.trim().toLowerCase();
  if (!s) return items.slice(0, limit);
  const out: CatalogItem[] = [];
  for (const i of items) {
    if (i.name.toLowerCase().includes(s) || i.sku.toLowerCase().includes(s) || i.barcode.includes(s)) {
      out.push(i);
      if (out.length >= limit) break;
    }
  }
  return out;
}
