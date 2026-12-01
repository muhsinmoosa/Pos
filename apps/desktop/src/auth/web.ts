import type { AuthConfig } from "@pos/api-client";
import type { AuthProvider, AuthSession } from "./types";

// Browser build: Authorization Code + PKCE with the `web` public client. Tokens live in sessionStorage
// (per tab, cleared when the tab closes). The redirect URI is a real path, e.g. http://localhost:5173/callback,
// because OAuth redirect URIs can't contain fragments; HashRouter takes over after we clean the URL.

const SESSION_KEY = "pos.auth.session";
const PENDING_KEY = "pos.auth.pending";

interface Endpoints {
  tokenEndpoint: string;
  revocationEndpoint: string;
  endSessionEndpoint: string;
  clientId: string;
  redirectUri: string;
}

interface Stored extends Endpoints {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt: number;
}

interface Pending extends Endpoints {
  verifier: string;
  state: string;
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const randomString = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

async function challengeFor(verifier: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

const read = <T,>(k: string): T | null => {
  try {
    const v = sessionStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
};
const write = (k: string, v: unknown) => {
  if (v == null) sessionStorage.removeItem(k);
  else sessionStorage.setItem(k, JSON.stringify(v));
};

class TokenError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function tokenRequest(endpoint: string, form: Record<string, string>) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new TokenError(res.status, data.error_description || data.error || `Token error ${res.status}`);
  return data as { access_token: string; refresh_token?: string; id_token?: string; expires_in?: number };
}

const toSession = (s: Stored): AuthSession => ({ accessToken: s.accessToken, expiresAt: s.expiresAt });

const isCallback = () => /\/callback\/?$/.test(location.pathname);

function cleanUrl() {
  const base = location.pathname.replace(/callback\/?$/, "");
  history.replaceState(null, "", `${base}#/`);
}

export function webAuth(): AuthProvider {
  let refreshing: Promise<AuthSession | null> | null = null;

  async function finishRedirect(): Promise<AuthSession | null> {
    const params = new URLSearchParams(location.search);
    const pending = read<Pending>(PENDING_KEY);
    write(PENDING_KEY, null);
    cleanUrl();
    if (params.get("error")) throw new Error(params.get("error_description") || params.get("error") || "Sign-in failed");
    if (!pending || params.get("state") !== pending.state) throw new Error("Sign-in failed: state mismatch. Please try again.");
    const code = params.get("code");
    if (!code) throw new Error("Sign-in failed: no authorization code.");
    const t = await tokenRequest(pending.tokenEndpoint, {
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.redirectUri,
      client_id: pending.clientId,
      code_verifier: pending.verifier,
    });
    const { verifier: _v, state: _s, ...endpoints } = pending;
    const stored: Stored = {
      ...endpoints,
      accessToken: t.access_token,
      refreshToken: t.refresh_token,
      idToken: t.id_token,
      expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000,
    };
    write(SESSION_KEY, stored);
    return toSession(stored);
  }

  async function doRefresh(): Promise<AuthSession | null> {
    const s = read<Stored>(SESSION_KEY);
    if (!s?.refreshToken) return null;
    try {
      const t = await tokenRequest(s.tokenEndpoint, {
        grant_type: "refresh_token",
        refresh_token: s.refreshToken,
        client_id: s.clientId,
      });
      const next: Stored = {
        ...s,
        accessToken: t.access_token,
        refreshToken: t.refresh_token ?? s.refreshToken,
        idToken: t.id_token ?? s.idToken,
        expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000,
      };
      write(SESSION_KEY, next);
      return toSession(next);
    } catch (e) {
      if (e instanceof TokenError && e.status >= 400 && e.status < 500) {
        write(SESSION_KEY, null);
        return null;
      }
      throw e;
    }
  }

  // React StrictMode runs start-up twice in development. The first run uses up the code and clears the URL, so
  // a second run would find no session yet and sign the user out. Both runs share one promise instead.
  let initializing: Promise<AuthSession | null> | null = null;

  return {
    kind: "web",
    init() {
      initializing ??= (async () => {
        if (isCallback() && (location.search.includes("code=") || location.search.includes("error="))) {
          return finishRedirect();
        }
        const s = read<Stored>(SESSION_KEY);
        if (!s) return null;
        if (s.expiresAt > Date.now() + 30_000) return toSession(s);
        return this.refresh();
      })().finally(() => (initializing = null));
      return initializing;
    },
    async signIn(c: AuthConfig) {
      const verifier = randomString(48);
      const state = randomString(16);
      const pending: Pending = {
        verifier,
        state,
        tokenEndpoint: c.tokenEndpoint,
        revocationEndpoint: c.revocationEndpoint,
        endSessionEndpoint: c.endSessionEndpoint,
        clientId: c.clients.web.clientId,
        redirectUri: c.clients.web.redirectUri,
      };
      write(PENDING_KEY, pending);
      const url = new URL(c.authorizationEndpoint);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: pending.clientId,
        redirect_uri: pending.redirectUri,
        scope: c.scopes.join(" "),
        state,
        code_challenge: await challengeFor(verifier),
        code_challenge_method: "S256",
      }).toString();
      location.assign(url.toString());
      return new Promise<never>(() => {}); // navigating away
    },
    refresh() {
      if (!refreshing) refreshing = doRefresh().finally(() => (refreshing = null));
      return refreshing;
    },
    async signOut() {
      const s = read<Stored>(SESSION_KEY);
      write(SESSION_KEY, null);
      if (!s) return;
      if (s.refreshToken) {
        await fetch(s.revocationEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: s.refreshToken, token_type_hint: "refresh_token", client_id: s.clientId }),
        }).catch(() => undefined);
      }
      if (s.idToken && s.endSessionEndpoint) {
        // End the Hydra/Kratos session too. Registered post-logout URI: the web app root.
        const url = new URL(s.endSessionEndpoint);
        url.search = new URLSearchParams({
          id_token_hint: s.idToken,
          post_logout_redirect_uri: new URL("/", s.redirectUri).toString(),
        }).toString();
        location.assign(url.toString());
      }
    },
  };
}
