import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Business, Me, Store } from "@pos/api-client";
import { api } from "./api";
import { auth } from "./auth";
import { isTransient } from "./errors";
import { getJSON, keys, remove, setJSON } from "./storage";
import { rolesOf, type AnyRole } from "./roles";

type Status = "loading" | "signedOut" | "ready";

interface SessionValue {
  status: Status;
  /** True when /me came from the on-device cache because the API was unreachable. */
  offline: boolean;
  me: Me | null;
  store: Store | null;
  business: Business | null;
  /** The caller's roles in the current store: business role (owner/admin) if any, plus every store role. */
  roles: AnyRole[];
  /** Modules on for the current business. */
  enabledModules: string[];
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  refreshMe: () => Promise<Me | null>;
  selectStore: (id: string | null) => Promise<void>;
}

const Ctx = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>("loading");
  const [offline, setOffline] = useState(false);
  const [me, setMe] = useState<Me | null>(null);
  const [storeId, setStoreId] = useState<string | null>(null);

  const refreshMe = useCallback(async () => {
    try {
      const m = await api.me();
      setMe(m);
      setOffline(false);
      await setJSON(keys.me, m);
      return m;
    } catch (e) {
      if (isTransient(e)) {
        const cached = await getJSON<Me>(keys.me);
        if (cached) {
          setMe(cached);
          setOffline(true);
          return cached;
        }
      }
      throw e;
    }
  }, []);

  // Startup: restore the session from the stored refresh token.
  useEffect(() => {
    let alive = true;
    (async () => {
      setStoreId(await getJSON<string>(keys.storeId));
      if (!(await auth.hasStoredSession())) {
        if (alive) setStatus("signedOut");
        return;
      }
      try {
        await refreshMe();
        if (alive) setStatus("ready");
      } catch {
        // Refresh token rejected (signed out) or the API failed with no cached profile.
        if (alive) setStatus("signedOut");
      }
    })();
    const off = auth.onChange((signedIn) => {
      if (!signedIn) {
        setMe(null);
        setStatus("signedOut");
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, [refreshMe]);

  const signIn = useCallback(async () => {
    if (!(await auth.signIn())) return;
    await refreshMe();
    setStatus("ready");
  }, [refreshMe]);

  const signOut = useCallback(async () => {
    await auth.signOut();
    await remove(keys.me);
    setMe(null);
    setStatus("signedOut");
  }, []);

  const selectStore = useCallback(async (id: string | null) => {
    setStoreId(id);
    if (id) await setJSON(keys.storeId, id);
    else await remove(keys.storeId);
  }, []);

  const value = useMemo<SessionValue>(() => {
    const store = me?.stores.find((s) => s.id === storeId) ?? null;
    const business =
      (store && me?.businesses.find((b) => b.id === store.businessId)) ?? me?.businesses[0] ?? null;
    return {
      status,
      offline,
      me,
      store,
      business,
      roles: rolesOf(store, business),
      enabledModules: business?.modules ?? [],
      signIn,
      signOut,
      refreshMe,
      selectStore,
    };
  }, [status, offline, me, storeId, signIn, signOut, refreshMe, selectStore]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}

/** For screens inside the store area, where a store is guaranteed. */
export function useStore() {
  const s = useSession();
  if (!s.store) throw new Error("No store selected");
  const currency = s.business?.currency ?? "INR";
  const pricesIncludeTax = s.business?.pricesIncludeTax ?? true;
  return { ...s, store: s.store, currency, pricesIncludeTax };
}
