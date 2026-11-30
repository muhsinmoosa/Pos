import type { AuthConfig } from "@pos/api-client";

export interface AuthSession {
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
}

/** One interface, two implementations: Electron (system browser + loopback) and web (redirect). */
export interface AuthProvider {
  kind: "electron" | "web";
  /** Restore a saved session, or finish a redirect sign-in. Throws on network errors. */
  init(): Promise<AuthSession | null>;
  /** Electron resolves with a session; web navigates away and never resolves. */
  signIn(config: AuthConfig): Promise<AuthSession | null>;
  /** Null when the refresh token is missing or rejected. Throws on network errors. */
  refresh(): Promise<AuthSession | null>;
  signOut(): Promise<void>;
}
