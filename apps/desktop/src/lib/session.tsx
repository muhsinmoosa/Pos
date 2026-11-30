import type { Business, Me, ModuleId, Store, StoreRole } from "@pos/api-client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "./api";
import { readJSON, removeKey, writeJSON } from "./storage";

const ME_KEY = "pos.me";
const STORE_KEY = "pos.storeId";

export interface Permissions {
  /** Business owner/admin: sees everything of the business's turned-on modules. */
  admin: boolean;
  /** Manager or above in the current store. */
  manager: boolean;
  owner: boolean;
  /** The caller's store roles in the current store (a person may hold several). */
  roles: ReadonlySet<StoreRole>;
}

export interface Session {
  me: Me;
  stores: Store[];
  store: Store | null;
  /** Business of the current store (or the first business when the user has no store yet). */
  business: Business | null;
  currency: string;
  pricesIncludeTax: boolean;
  /** Modules turned on for the current business. */
  modules: readonly ModuleId[];
  can: Permissions;
  setStoreId: (id: string) => void;
  reloadMe: () => Promise<unknown>;
}

const Ctx = createContext<Session | null>(null);

export function useMeQuery(enabled: boolean) {
  return useQuery({
    queryKey: ["me"],
    queryFn: async () => {
      const me = await api.me();
      writeJSON(ME_KEY, me); // for offline start-up
      return me;
    },
    enabled,
    initialData: () => readJSON<Me | undefined>(ME_KEY, undefined),
    initialDataUpdatedAt: 0, // always revalidate cached data
    staleTime: 60_000,
  });
}

export const clearCachedMe = () => removeKey(ME_KEY);

export function SessionProvider({ me, children }: { me: Me; children: ReactNode }) {
  const qc = useQueryClient();
  const [storeId, setStoreIdState] = useState<string | null>(() => readJSON<string | null>(STORE_KEY, null));

  const store = useMemo(
    () => me.stores.find((s) => s.id === storeId) ?? me.stores[0] ?? null,
    [me.stores, storeId],
  );
  useEffect(() => {
    if (store && store.id !== storeId) setStoreIdState(store.id);
  }, [store, storeId]);

  const setStoreId = useCallback((id: string) => {
    writeJSON(STORE_KEY, id);
    setStoreIdState(id);
  }, []);

  const business = useMemo(
    () => (store ? me.businesses.find((b) => b.id === store.businessId) : me.businesses[0]) ?? null,
    [me.businesses, store],
  );

  const can = useMemo<Permissions>(() => {
    const sr = store?.role;
    const roles = new Set<StoreRole>(store?.roles ?? []);
    const admin = !!business?.role || sr === "owner" || sr === "admin";
    return {
      admin,
      manager: admin || roles.has("manager") || sr === "manager",
      owner: business?.role === "owner" || sr === "owner",
      roles,
    };
  }, [business, store]);

  const reloadMe = useCallback(() => qc.invalidateQueries({ queryKey: ["me"] }), [qc]);

  const value = useMemo<Session>(
    () => ({
      me,
      stores: me.stores,
      store,
      business,
      currency: business?.currency ?? "INR",
      pricesIncludeTax: business?.pricesIncludeTax ?? false,
      // A cached account from before modules existed (offline start-up) was retail-only.
      modules: business ? business.modules ?? ["retail"] : [],
      can,
      setStoreId,
      reloadMe,
    }),
    [me, store, business, can, setStoreId, reloadMe],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): Session {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}
