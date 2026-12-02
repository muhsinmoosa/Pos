import type { CatalogItem, ProductBarcode } from "@pos/api-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api";
import { idbGet, idbSet } from "../../offline/idb";

// Store catalog cached in IndexedDB so the register can search and scan without the network.
// Sync: full load on first use and every FULL_MS (to drop products that were deactivated), and
// incremental `updatedSince` pulls every INCREMENTAL_MS.

const PAGE = 500;
const INCREMENTAL_MS = 60_000;
const FULL_MS = 30 * 60_000;

interface Snapshot {
  items: CatalogItem[];
  /** Highest updatedAt seen: the cursor for updatedSince. */
  cursor: string | null;
  fullSyncedAt: number;
  syncedAt: number;
}

const key = (sid: string) => `catalog:${sid}`;

async function fetchAll(sid: string, updatedSince?: string): Promise<CatalogItem[]> {
  const out: CatalogItem[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await api.retail.catalog(sid, { updatedSince, limit: PAGE, offset });
    out.push(...page.items);
    if (page.items.length < PAGE || out.length >= page.total) break;
  }
  return out;
}

const maxUpdated = (items: CatalogItem[], start: string | null) =>
  items.reduce<string | null>((m, i) => (!m || i.updatedAt > m ? i.updatedAt : m), start);

export interface CatalogState {
  items: CatalogItem[];
  byBarcode: Map<string, CatalogItem>;
  bySku: Map<string, CatalogItem>;
  /** Extra (pack) barcodes → the product and the pack. */
  packs: Map<string, { item: CatalogItem; pack: ProductBarcode }>;
  /** Weighing-scale item codes. */
  byPlu: Map<string, CatalogItem>;
  loading: boolean;
  error: string | null;
  syncedAt: number | null;
  sync: (full?: boolean) => Promise<void>;
  /** Locally reduce stock after a sale (server stays authoritative; next sync corrects it). */
  applySold: (lines: { productId: string; quantity: number }[]) => void;
}

export function useCatalog(storeId: string | null): CatalogState {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const snapRef = useRef<Snapshot | null>(null);
  const syncing = useRef(false);

  const save = useCallback(
    (s: Snapshot) => {
      snapRef.current = s;
      setSnap(s);
      if (storeId) void idbSet(key(storeId), s).catch(() => undefined);
    },
    [storeId],
  );

  const sync = useCallback(
    async (full = false) => {
      if (!storeId || syncing.current) return;
      syncing.current = true;
      setLoading(true);
      try {
        const cur = snapRef.current;
        const doFull = full || !cur || !cur.cursor || Date.now() - cur.fullSyncedAt > FULL_MS;
        if (doFull) {
          const items = await fetchAll(storeId);
          save({ items, cursor: maxUpdated(items, null), fullSyncedAt: Date.now(), syncedAt: Date.now() });
        } else {
          const changed = await fetchAll(storeId, cur.cursor ?? undefined);
          if (changed.length) {
            const map = new Map(cur.items.map((i) => [i.id, i]));
            for (const c of changed) {
              if (c.active === false) map.delete(c.id);
              else map.set(c.id, c);
            }
            const items = [...map.values()];
            save({ ...cur, items, cursor: maxUpdated(changed, cur.cursor), syncedAt: Date.now() });
          } else {
            save({ ...cur, syncedAt: Date.now() });
          }
        }
        setError(null);
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        syncing.current = false;
        setLoading(false);
      }
    },
    [storeId, save],
  );

  // Load from cache, then sync.
  useEffect(() => {
    snapRef.current = null;
    setSnap(null);
    setError(null);
    if (!storeId) return;
    let cancelled = false;
    void idbGet<Snapshot>(key(storeId)).then((cached) => {
      if (cancelled) return;
      if (cached) {
        snapRef.current = cached;
        setSnap(cached);
      }
      void sync();
    });
    const t = setInterval(() => void sync(), INCREMENTAL_MS);
    const online = () => void sync();
    window.addEventListener("online", online);
    return () => {
      cancelled = true;
      clearInterval(t);
      window.removeEventListener("online", online);
    };
  }, [storeId, sync]);

  const applySold = useCallback(
    (lines: { productId: string; quantity: number }[]) => {
      const cur = snapRef.current;
      if (!cur) return;
      const sold = new Map<string, number>();
      for (const l of lines) sold.set(l.productId, (sold.get(l.productId) ?? 0) + l.quantity);
      save({ ...cur, items: cur.items.map((i) => (sold.has(i.id) ? { ...i, stock: i.stock - sold.get(i.id)! } : i)) });
    },
    [save],
  );

  const items = useMemo(() => snap?.items ?? [], [snap]);
  const { byBarcode, bySku, packs, byPlu } = useMemo(() => {
    const byBarcode = new Map<string, CatalogItem>();
    const bySku = new Map<string, CatalogItem>();
    const packs = new Map<string, { item: CatalogItem; pack: ProductBarcode }>();
    const byPlu = new Map<string, CatalogItem>();
    for (const i of items) {
      if (i.barcode) byBarcode.set(i.barcode, i);
      if (i.sku) bySku.set(i.sku.toLowerCase(), i);
      for (const b of i.barcodes ?? []) if (b.barcode) packs.set(b.barcode, { item: i, pack: b });
      // PLUs are compared without leading zeros, like decodeScaleLabel reads them.
      if (i.plu) byPlu.set(i.plu.replace(/^0+/, "") || "0", i);
    }
    return { byBarcode, bySku, packs, byPlu };
  }, [items]);

  return { items, byBarcode, bySku, packs, byPlu, loading, error, syncedAt: snap?.syncedAt ?? null, sync, applySold };
}

/** Case-insensitive search over name / sku / barcode; name-prefix matches first. */
export function searchCatalog(items: CatalogItem[], q: string, limit = 30): CatalogItem[] {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  const words = s.split(/\s+/);
  const scored: { i: CatalogItem; score: number }[] = [];
  for (const i of items) {
    const name = i.name.toLowerCase();
    if (i.barcode.startsWith(s) || i.sku.toLowerCase().startsWith(s)) scored.push({ i, score: 0 });
    else if (name.startsWith(s)) scored.push({ i, score: 1 });
    else if (words.every((w) => name.includes(w))) scored.push({ i, score: 2 });
  }
  scored.sort((a, b) => a.score - b.score || a.i.name.localeCompare(b.i.name));
  return scored.slice(0, limit).map((x) => x.i);
}
