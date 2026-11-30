import { shell } from "electron";
import type { BridgeTokens, DesktopAuthParams } from "./bridge";
import { waitForLoopback } from "./loopback";
import { pkcePair, randomState } from "./pkce";
import { clearSession, loadSession, saveSession, type StoredSession } from "./tokenStore";

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
  token_type: string;
}

const httpsOrLoopback = (u: string) => {
  const url = new URL(u);
  return url.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
};

async function tokenRequest(endpoint: string, form: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const err = new Error(String(data.error_description ?? data.error ?? `Token endpoint returned ${res.status}`));
    (err as Error & { oauthError?: unknown; status?: number }).oauthError = data.error;
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  return data as unknown as TokenResponse;
}

const toBridge = (t: TokenResponse): BridgeTokens => ({
  accessToken: t.access_token,
  expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000,
  scope: t.scope,
});

let signInInFlight: Promise<BridgeTokens> | null = null;

export function signIn(p: DesktopAuthParams, focusApp: () => void): Promise<BridgeTokens> {
  // A second click while the browser is open reuses the pending attempt (the port can only be bound once).
  if (signInInFlight) return signInInFlight;
  signInInFlight = doSignIn(p, focusApp).finally(() => {
    signInInFlight = null;
  });
  return signInInFlight;
}

/** Loopback listener waiting for the post-logout redirect; cancelled when a new sign-in needs the port. */
let pendingLogout: { ac: AbortController; done: Promise<unknown> } | null = null;

async function doSignIn(p: DesktopAuthParams, focusApp: () => void): Promise<BridgeTokens> {
  if (pendingLogout) {
    pendingLogout.ac.abort();
    await pendingLogout.done.catch(() => undefined);
    pendingLogout = null;
  }
  for (const u of [p.authorizationEndpoint, p.tokenEndpoint]) {
    if (!httpsOrLoopback(u)) throw new Error(`Refusing non-HTTPS OAuth endpoint: ${u}`);
  }
  const { verifier, challenge } = pkcePair();
  const state = randomState();
  const authUrl = new URL(p.authorizationEndpoint);
  authUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    scope: p.scopes.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();

  const params = await waitForLoopback(p.redirectUri, {
    timeoutMs: 5 * 60_000,
    successTitle: "Signed in",
    successBody: "You can close this tab and return to the POS app.",
    onListening: () => void shell.openExternal(authUrl.toString()),
  });
  focusApp();

  if (params.get("error")) {
    throw new Error(params.get("error_description") || params.get("error") || "Sign-in failed");
  }
  if (params.get("state") !== state) throw new Error("Sign-in failed: state mismatch.");
  const code = params.get("code");
  if (!code) throw new Error("Sign-in failed: no authorization code.");

  const t = await tokenRequest(p.tokenEndpoint, {
    grant_type: "authorization_code",
    code,
    redirect_uri: p.redirectUri,
    client_id: p.clientId,
    code_verifier: verifier,
  });
  if (t.refresh_token) {
    await saveSession({
      refreshToken: t.refresh_token,
      idToken: t.id_token,
      tokenEndpoint: p.tokenEndpoint,
      revocationEndpoint: p.revocationEndpoint,
      endSessionEndpoint: p.endSessionEndpoint,
      clientId: p.clientId,
      redirectUri: p.redirectUri,
    });
  }
  return toBridge(t);
}

let refreshInFlight: Promise<BridgeTokens | null> | null = null;

/** Single-flight refresh: Hydra rotates refresh tokens, so two parallel refreshes would invalidate each other. */
export function refresh(): Promise<BridgeTokens | null> {
  if (!refreshInFlight) {
    refreshInFlight = doRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

async function doRefresh(): Promise<BridgeTokens | null> {
  const s = await loadSession();
  if (!s) return null;
  try {
    const t = await tokenRequest(s.tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: s.refreshToken,
      client_id: s.clientId,
    });
    await saveSession({ ...s, refreshToken: t.refresh_token ?? s.refreshToken, idToken: t.id_token ?? s.idToken });
    return toBridge(t);
  } catch (e) {
    // Only forget the session when the server rejected it; keep it on network errors (offline till).
    if ((e as { status?: number }).status && (e as { status: number }).status >= 400 && (e as { status: number }).status < 500) {
      await clearSession();
      return null;
    }
    throw e;
  }
}

export async function signOut(endSession: boolean): Promise<void> {
  const s: StoredSession | null = await loadSession();
  await clearSession();
  if (!s) return;
  try {
    await fetch(s.revocationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: s.refreshToken, token_type_hint: "refresh_token", client_id: s.clientId }).toString(),
    });
  } catch {
    /* offline: the token is deleted locally anyway */
  }
  if (endSession && s.idToken) {
    // End the Hydra/Kratos browser session too, so the next cashier has to log in. Registered post-logout URI:
    // http://127.0.0.1:53682/logout (same loopback port as the sign-in redirect).
    const postLogout = new URL("/logout", s.redirectUri).toString();
    const url = new URL(s.endSessionEndpoint);
    url.search = new URLSearchParams({ id_token_hint: s.idToken, post_logout_redirect_uri: postLogout }).toString();
    const ac = new AbortController();
    const done = waitForLoopback(postLogout, {
      timeoutMs: 2 * 60_000,
      successTitle: "Signed out",
      successBody: "You can close this tab.",
      signal: ac.signal,
      onListening: () => void shell.openExternal(url.toString()),
    }).catch(() => {
      /* user closed the tab, port busy or cancelled: nothing else to do */
    });
    pendingLogout = { ac, done };
    void done.finally(() => {
      if (pendingLogout?.done === done) pendingLogout = null;
    });
  }
}
