// Tabs the server turns out not to offer, per store (e.g. Swiggy/Zomato when the server has online ordering off).
// Kept out of registry.ts so the registry stays pure; the (main) layout passes the set to visibleTabs().
import { useEffect, useSyncExternalStore } from "react";
import { ApiError } from "@pos/api-client";
import { api } from "../api";

/** storeId → tab names that answered 404. */
const unavailable = new Map<string, Set<string>>();
const probed = new Set<string>();
const listeners = new Set<() => void>();
const EMPTY: ReadonlySet<string> = new Set();

function mark(storeId: string, tab: string, off: boolean) {
  const cur = unavailable.get(storeId) ?? new Set<string>();
  if (cur.has(tab) === off) return;
  const next = new Set(cur);
  if (off) next.add(tab);
  else next.delete(tab);
  unavailable.set(storeId, next);
  listeners.forEach((l) => l());
}

/** Per module: probes that decide whether a tab is offered. Only a 404 hides a tab (offline keeps it). */
const probes: Record<string, { tab: string; run: (storeId: string) => Promise<unknown> }[]> = {
  restaurant: [{ tab: "online", run: (sid) => api.restaurant.onlineProviders(sid) }],
};

async function probe(storeId: string, module: string) {
  const key = `${storeId}:${module}`;
  if (probed.has(key)) return;
  probed.add(key);
  for (const p of probes[module] ?? []) {
    try {
      await p.run(storeId);
      mark(storeId, p.tab, false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) mark(storeId, p.tab, true);
      else if (!(e instanceof ApiError)) probed.delete(key); // offline: try again next time
    }
  }
}

/** A screen learnt the feature is off (404) or on: keep the tab bar in step. */
export function reportTabAvailable(storeId: string, tab: string, available: boolean) {
  mark(storeId, tab, !available);
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** Tab names to hide for this store; probes each enabled module once per store. */
export function useUnavailableTabs(storeId: string | undefined, enabledModules: readonly string[]): ReadonlySet<string> {
  const set = useSyncExternalStore(subscribe, () => (storeId ? unavailable.get(storeId) ?? EMPTY : EMPTY));
  const mods = enabledModules.join(",");
  useEffect(() => {
    if (!storeId) return;
    for (const m of mods.split(",")) if (probes[m]) probe(storeId, m).catch(() => {});
  }, [storeId, mods]);
  return set;
}
