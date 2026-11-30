import type { AuthConfig } from "@pos/api-client";
import type { PosBridge } from "../../electron/bridge";
import type { AuthProvider } from "./types";

/** Electron: PKCE + loopback redirect run in the main process; the refresh token stays there (safeStorage). */
export function electronAuth(bridge: PosBridge): AuthProvider {
  return {
    kind: "electron",
    init: () => bridge.restoreSession(),
    signIn: (c: AuthConfig) =>
      bridge.signIn({
        authorizationEndpoint: c.authorizationEndpoint,
        tokenEndpoint: c.tokenEndpoint,
        revocationEndpoint: c.revocationEndpoint,
        endSessionEndpoint: c.endSessionEndpoint,
        clientId: c.clients.desktop.clientId,
        redirectUri: c.clients.desktop.redirectUri,
        scopes: c.scopes,
      }),
    refresh: () => bridge.refresh(),
    signOut: () => bridge.signOut({ endSession: true }),
  };
}
