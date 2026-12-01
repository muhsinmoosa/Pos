// GET /public/modules: the server's modules with their roles and limit names. Cached in memory and on the device
// (so limit names and role names still show offline).
import { useEffect, useSyncExternalStore } from "react";
import type { ModuleInfo, RoleInfo } from "@pos/api-client";
import { api } from "./api";
import { getJSON, keys, setJSON } from "./storage";

let infos: ModuleInfo[] | null = null;
let loading: Promise<ModuleInfo[] | null> | null = null;
const listeners = new Set<() => void>();

/** Used until the server's list arrives. */
const fallbackLimitNames: Record<string, string> = {
  stores: "Locations",
  "retail.active_products": "Active products",
  "restaurant.menu_items": "Active dishes",
};
const fallbackRoleNames: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  manager: "Manager",
  cashier: "Cashier",
  waiter: "Waiter",
  kitchen: "Kitchen",
  biller: "Billing counter",
};

export function loadModuleInfo(force = false): Promise<ModuleInfo[] | null> {
  if (infos && !force) return Promise.resolve(infos);
  if (!loading) {
    loading = (async () => {
      if (!infos) {
        const cached = await getJSON<ModuleInfo[]>(keys.modules);
        if (cached && !infos) {
          infos = cached;
          listeners.forEach((l) => l());
        }
      }
      try {
        const fresh = await api.modules();
        infos = fresh;
        await setJSON(keys.modules, fresh);
        listeners.forEach((l) => l());
      } catch {
        // Offline: keep the cached copy.
      }
      return infos;
    })().finally(() => {
      loading = null;
    });
  }
  return loading;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** The server's module list (null until loaded). */
export function useModuleInfo(): ModuleInfo[] | null {
  const v = useSyncExternalStore(subscribe, () => infos);
  useEffect(() => {
    loadModuleInfo().catch(() => {});
  }, []);
  return v;
}

export function limitName(key: string): string {
  for (const m of infos ?? []) {
    const l = m.limits.find((x) => x.key === key);
    if (l) return l.name;
  }
  return fallbackLimitNames[key] ?? key;
}

export function roleInfo(id: string): RoleInfo | undefined {
  for (const m of infos ?? []) {
    const r = m.roles.find((x) => x.id === id);
    if (r) return r;
  }
  return undefined;
}

export function roleName(id: string): string {
  return roleInfo(id)?.name ?? fallbackRoleNames[id] ?? id;
}

/** Roles a module adds (core: manager). */
export function moduleRoles(id: string): RoleInfo[] {
  return infos?.find((m) => m.id === id)?.roles ?? [];
}

export function planName(plan: string): string {
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}
