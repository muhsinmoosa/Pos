import type { LimitKey, ModuleInfo, RoleInfo } from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { publicApi } from "./api";
import { readJSON, writeJSON } from "./storage";

// What the server offers (GET /public/modules): the core (id "core", first) and every module, with their store
// roles and plan limits. The app uses it for role names, limit names and the module choices in onboarding/settings.
// Cached in localStorage so names are right offline; the fallback below is used until the first answer.

const KEY = "pos.modules";

export const FALLBACK_MODULES: ModuleInfo[] = [
  {
    id: "core",
    name: "Core",
    description: "Businesses, locations and staff",
    roles: [
      { id: "manager", name: "Manager", description: "Runs this location: staff, stock, settings of the turned-on modules", elevated: true },
    ],
    limits: [{ key: "stores", name: "Locations" }],
  },
  {
    id: "retail",
    name: "Retail",
    description: "Supermarkets, groceries and shops",
    roles: [{ id: "cashier", name: "Cashier", description: "Sells at the till and looks up sales", elevated: false }],
    limits: [{ key: "retail.active_products", name: "Active products" }],
  },
  {
    id: "restaurant",
    name: "Restaurant",
    description: "Restaurants and hotels: menu and recipes, tables, KOT and kitchen display, bills, ingredient stock, Swiggy and Zomato orders",
    roles: [
      { id: "waiter", name: "Waiter", description: "Takes orders at tables and sends them to the kitchen", elevated: false },
      { id: "kitchen", name: "Kitchen", description: "Sees kitchen tickets and marks them preparing and ready", elevated: false },
      { id: "biller", name: "Billing", description: "Takes orders, prints bills and takes payments", elevated: false },
    ],
    limits: [{ key: "restaurant.menu_items", name: "Active menu items" }],
  },
];

let current: ModuleInfo[] = readJSON<ModuleInfo[]>(KEY, FALLBACK_MODULES);

/** The server's module list (cached; refreshed once per app start). */
export function useModuleCatalog(): ModuleInfo[] {
  const q = useQuery({
    queryKey: ["publicModules"],
    queryFn: async () => {
      const mods = await publicApi.modules();
      current = mods;
      writeJSON(KEY, mods);
      return mods;
    },
    staleTime: Infinity,
    initialData: current,
    initialDataUpdatedAt: 0,
  });
  return q.data ?? current;
}

/** Display name of a plan limit ("restaurant.menu_items" → "Active menu items"). Works outside React (error messages). */
export function limitName(key: string, mods: ModuleInfo[] = current): string {
  for (const m of mods) {
    const l = m.limits?.find((x) => x.key === key);
    if (l) return l.name;
  }
  const tail = key.split(".").pop() ?? key;
  return tail.charAt(0).toUpperCase() + tail.slice(1).replace(/_/g, " ");
}

/** The module a limit key belongs to ("core" for un-prefixed keys like "stores"). */
export const limitModule = (key: LimitKey) => (key.includes(".") ? key.split(".")[0] : "core");

/** Roles a person can be given in a store of a business with these modules on: core roles first. */
export function rolesFor(modules: readonly string[], mods: ModuleInfo[]): (RoleInfo & { module: string })[] {
  return mods
    .filter((m) => m.id === "core" || modules.includes(m.id))
    .flatMap((m) => (m.roles ?? []).map((r) => ({ ...r, module: m.id })));
}

export function roleName(id: string, mods: ModuleInfo[] = current): string {
  if (id === "owner") return "Owner";
  if (id === "admin") return "Admin";
  for (const m of mods) {
    const r = m.roles?.find((x) => x.id === id);
    if (r) return r.name;
  }
  return id;
}
