// The `window.pos` bridge exposed by electron/preload.ts. Shared by main, preload and renderer.

/** Tokens handed to the renderer. The refresh token never leaves the main process. */
export interface BridgeTokens {
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  scope?: string;
}

export interface DesktopAuthParams {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  endSessionEndpoint: string;
  clientId: string;
  /** Loopback redirect, e.g. http://127.0.0.1:53682/callback (RFC 8252). */
  redirectUri: string;
  scopes: string[];
}

export interface PrintOptions {
  /** Print straight to the printer without a dialog. Default true. */
  silent?: boolean;
  /** Printer name; default printer when omitted. */
  deviceName?: string;
}

export interface PrinterInfo {
  name: string;
  displayName: string;
  isDefault: boolean;
}

export interface PosBridge {
  platform: string;
  appVersion: string;
  /** Opens the system browser, waits for the loopback redirect and exchanges the code (PKCE). */
  signIn(params: DesktopAuthParams): Promise<BridgeTokens>;
  /** Uses the stored (encrypted) refresh token to get a fresh access token; null if none. */
  restoreSession(): Promise<BridgeTokens | null>;
  /** Refreshes the access token; null when the refresh token is gone or rejected. */
  refresh(): Promise<BridgeTokens | null>;
  /** Revokes the refresh token, deletes it, and (endSession) logs out of the browser session. */
  signOut(opts?: { endSession?: boolean }): Promise<void>;
  printReceipt(html: string, opts?: PrintOptions): Promise<{ ok: boolean; error?: string }>;
  listPrinters(): Promise<PrinterInfo[]>;
}
