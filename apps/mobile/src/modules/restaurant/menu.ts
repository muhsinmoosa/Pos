// The outlet menu (dishes with this outlet's price and availability), cached in memory per store so the order
// screen opens instantly; refreshed whenever a screen asks.
import { useCallback, useEffect, useState } from "react";
import type { MenuCategory, MenuItem } from "@pos/api-client";
import { api } from "../../api";

interface MenuData {
  items: MenuItem[];
  categories: MenuCategory[];
}

const cache = new Map<string, MenuData>();

export async function loadMenu(storeId: string, businessId: string): Promise<MenuData> {
  const [items, categories] = await Promise.all([
    api.restaurant.menu(storeId),
    // Category names are business-wide; if this role can't read them, dishes are listed without groups.
    api.restaurant.categories(businessId).catch(() => cache.get(storeId)?.categories ?? []),
  ]);
  const data = { items, categories: [...categories].sort((a, b) => a.position - b.position) };
  cache.set(storeId, data);
  return data;
}

export function useMenu(storeId: string, businessId: string) {
  const [data, setData] = useState<MenuData | null>(cache.get(storeId) ?? null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(async () => {
    try {
      setData(await loadMenu(storeId, businessId));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [storeId, businessId]);
  useEffect(() => {
    setData(cache.get(storeId) ?? null);
    reload();
  }, [storeId, reload]);
  return { menu: data, error, reload };
}

/** Price at this outlet. */
export const outletPrice = (i: MenuItem) => i.outlet?.price ?? i.price;
export const isAvailable = (i: MenuItem) => i.outlet?.available ?? i.active;
