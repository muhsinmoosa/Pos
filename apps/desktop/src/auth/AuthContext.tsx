import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { authHooks, errorMessage, isNetworkError, publicApi } from "../lib/api";
import { auth, type AuthSession } from "./index";

type Status = "loading" | "signedOut" | "signedIn";

interface AuthState {
  status: Status;
  /** True when signed in from a stored session but the token couldn't be refreshed (offline till). */
  offline: boolean;
  error: string | null;
  busy: boolean;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

/** Marker that a desktop/web session existed, so the till can keep selling offline after a restart. */
const HAD_SESSION_KEY = "pos.hadSession";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>("loading");
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const session = useRef<AuthSession | null>(null);
  const refreshing = useRef<Promise<boolean> | null>(null);

  const accept = useCallback((s: AuthSession | null) => {
    session.current = s;
    if (s) {
      localStorage.setItem(HAD_SESSION_KEY, "1");
      setOffline(false);
      setStatus("signedIn");
    } else {
      localStorage.removeItem(HAD_SESSION_KEY);
      setStatus("signedOut");
    }
  }, []);

  /** Single-flight refresh. Returns true if a fresh token is available. */
  const refresh = useCallback((): Promise<boolean> => {
    if (!refreshing.current) {
      refreshing.current = auth
        .refresh()
        .then((s) => {
          accept(s);
          return !!s;
        })
        .catch((e) => {
          if (isNetworkError(e)) {
            setOffline(true);
            return false; // keep the session; requests fail as network errors and sales go to the outbox
          }
          accept(null);
          return false;
        })
        .finally(() => (refreshing.current = null));
    }
    return refreshing.current;
  }, [accept]);

  useEffect(() => {
    authHooks.getAccessToken = async () => {
      const s = session.current;
      if (!s) return null;
      if (s.expiresAt - Date.now() < 30_000) await refresh();
      return session.current?.accessToken ?? null;
    };
    authHooks.onUnauthorized = () => refresh();
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    auth
      .init()
      .then((s) => !cancelled && accept(s))
      .catch((e) => {
        if (cancelled) return;
        if (isNetworkError(e) && localStorage.getItem(HAD_SESSION_KEY)) {
          // Offline at start-up with a stored session: let the till work from cache.
          setOffline(true);
          setStatus("signedIn");
        } else {
          setError(errorMessage(e));
          setStatus("signedOut");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [accept]);

  // When we come back online in offline mode, try to get a token again.
  useEffect(() => {
    if (!offline) return;
    const retry = () => void refresh();
    window.addEventListener("online", retry);
    const t = setInterval(retry, 60_000);
    return () => {
      window.removeEventListener("online", retry);
      clearInterval(t);
    };
  }, [offline, refresh]);

  const signIn = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const config = await publicApi.authConfig();
      accept(await auth.signIn(config));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [accept]);

  const signOut = useCallback(async () => {
    setBusy(true);
    try {
      await auth.signOut();
    } finally {
      setBusy(false);
      accept(null);
    }
  }, [accept]);

  const value = useMemo(
    () => ({ status, offline, error, busy, signIn, signOut }),
    [status, offline, error, busy, signIn, signOut],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth outside AuthProvider");
  return v;
}
