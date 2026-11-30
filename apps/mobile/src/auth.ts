// OAuth 2.0 Authorization Code + PKCE against Ory Hydra (public client, no secret).
// The refresh token lives in SecureStore; the access token only in memory.
import * as AuthSession from "expo-auth-session";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import Constants, { ExecutionEnvironment } from "expo-constants";
import { PosClient, type AuthConfig } from "@pos/api-client";
import { API_URL, DEFAULT_REDIRECT_URI } from "./config";
import { getJSON, setJSON } from "./storage";

WebBrowser.maybeCompleteAuthSession();

const K_REFRESH = "pos_refresh_token";
const K_ID_TOKEN = "pos_id_token";
const K_AUTH_CONFIG = "pos.authConfig";

type Listener = (signedIn: boolean) => void;

class AuthManager {
  private accessToken: string | null = null;
  private expiresAt = 0; // epoch ms
  private refreshing: Promise<string | null> | null = null;
  private config: AuthConfig | null = null;
  private listeners = new Set<Listener>();
  /** Unauthenticated client for /public endpoints. */
  private publicClient = new PosClient({ baseUrl: API_URL, getAccessToken: () => null });

  onChange(l: Listener) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  private emit(signedIn: boolean) {
    this.listeners.forEach((l) => l(signedIn));
  }

  async getConfig(): Promise<AuthConfig> {
    if (this.config) return this.config;
    try {
      this.config = await this.publicClient.authConfig();
      await setJSON(K_AUTH_CONFIG, this.config);
    } catch (e) {
      // Offline start: use the last config we saw so token refresh can still be attempted later.
      const cached = await getJSON<AuthConfig>(K_AUTH_CONFIG);
      if (!cached) throw e;
      this.config = cached;
    }
    return this.config;
  }

  private discovery(c: AuthConfig): AuthSession.DiscoveryDocument {
    return {
      authorizationEndpoint: c.authorizationEndpoint,
      tokenEndpoint: c.tokenEndpoint,
      revocationEndpoint: c.revocationEndpoint,
      endSessionEndpoint: c.endSessionEndpoint,
    };
  }

  private scopes(c: AuthConfig): string[] {
    const s = new Set(c.scopes);
    s.add("openid");
    s.add("offline_access"); // Hydra only issues refresh tokens for this scope
    return [...s];
  }

  private redirectUri(c: AuthConfig) {
    // Expo Go cannot receive the app's own posapp:// scheme; it uses exp://<host>/--/callback,
    // which must then also be registered on the Hydra client (development only).
    if (Constants.executionEnvironment === ExecutionEnvironment.StoreClient) {
      return AuthSession.makeRedirectUri({ path: "callback" });
    }
    return c.clients.mobile.redirectUri || DEFAULT_REDIRECT_URI;
  }

  async hasStoredSession(): Promise<boolean> {
    return !!(await SecureStore.getItemAsync(K_REFRESH));
  }

  private async store(t: AuthSession.TokenResponse) {
    this.accessToken = t.accessToken;
    this.expiresAt = Date.now() + (t.expiresIn ?? 300) * 1000;
    if (t.refreshToken) await SecureStore.setItemAsync(K_REFRESH, t.refreshToken);
    if (t.idToken) await SecureStore.setItemAsync(K_ID_TOKEN, t.idToken);
  }

  /** Opens the Hydra login page in the system browser. Returns false if the user cancelled. */
  async signIn(): Promise<boolean> {
    const c = await this.getConfig();
    const discovery = this.discovery(c);
    const redirectUri = this.redirectUri(c);
    const request = new AuthSession.AuthRequest({
      clientId: c.clients.mobile.clientId,
      redirectUri,
      scopes: this.scopes(c),
      responseType: AuthSession.ResponseType.Code,
      usePKCE: true,
    });
    const result = await request.promptAsync(discovery);
    if (result.type === "error") throw new Error(result.error?.description || result.params.error || "Sign-in failed");
    if (result.type !== "success") return false;
    const tokens = await AuthSession.exchangeCodeAsync(
      {
        clientId: c.clients.mobile.clientId,
        code: result.params.code,
        redirectUri,
        extraParams: { code_verifier: request.codeVerifier ?? "" },
      },
      discovery,
    );
    await this.store(tokens);
    this.emit(true);
    return true;
  }

  /** Current access token, refreshing it first when it is (about to be) expired. */
  async getAccessToken(): Promise<string | null> {
    if (this.accessToken && Date.now() < this.expiresAt - 30_000) return this.accessToken;
    return this.refresh();
  }

  /**
   * Single-flight refresh. Network errors are re-thrown (so callers can queue work offline);
   * a rejected refresh token signs the user out and resolves to null.
   */
  refresh(): Promise<string | null> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(): Promise<string | null> {
    const refreshToken = await SecureStore.getItemAsync(K_REFRESH);
    if (!refreshToken) return null;
    const c = await this.getConfig();
    try {
      const t = await AuthSession.refreshAsync(
        { clientId: c.clients.mobile.clientId, refreshToken, scopes: this.scopes(c) },
        this.discovery(c),
      );
      // Hydra rotates refresh tokens; keep the old one only if none was returned.
      if (!t.refreshToken) t.refreshToken = refreshToken;
      await this.store(t);
      return t.accessToken;
    } catch (e) {
      // Only an explicit OAuth error from Hydra (invalid_grant: revoked/expired/reused token)
      // ends the session. Network trouble or a 5xx must not sign the cashier out mid-shift.
      if (!(e instanceof AuthSession.TokenError)) throw e;
      await this.clear();
      this.emit(false);
      return null;
    }
  }

  /** For PosClient.onUnauthorized: try a refresh once; true = retry the request. */
  async handleUnauthorized(): Promise<boolean> {
    this.accessToken = null;
    try {
      return !!(await this.refresh());
    } catch {
      return false;
    }
  }

  private async clear() {
    this.accessToken = null;
    this.expiresAt = 0;
    await SecureStore.deleteItemAsync(K_REFRESH);
    await SecureStore.deleteItemAsync(K_ID_TOKEN);
  }

  /** Revoke the refresh token and end the Hydra/Kratos browser session (best effort). */
  async signOut(): Promise<void> {
    const refreshToken = await SecureStore.getItemAsync(K_REFRESH);
    const idToken = await SecureStore.getItemAsync(K_ID_TOKEN);
    await this.clear();
    this.emit(false);
    let c: AuthConfig | null = null;
    try {
      c = await this.getConfig();
    } catch {
      return;
    }
    if (refreshToken && c.revocationEndpoint) {
      AuthSession.revokeAsync(
        { token: refreshToken, tokenTypeHint: AuthSession.TokenTypeHint.RefreshToken, clientId: c.clients.mobile.clientId },
        this.discovery(c),
      ).catch(() => {});
    }
    if (idToken && c.endSessionEndpoint) {
      const url =
        `${c.endSessionEndpoint}?id_token_hint=${encodeURIComponent(idToken)}` +
        `&post_logout_redirect_uri=${encodeURIComponent(this.redirectUri(c))}`;
      WebBrowser.openAuthSessionAsync(url, this.redirectUri(c)).catch(() => {});
    }
  }
}

export const auth = new AuthManager();
