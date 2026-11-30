import { ApiError, PosClient } from "@pos/api-client";
import { limitName } from "./moduleCatalog";

export const API_URL = (import.meta.env.VITE_API_URL || "http://localhost:8080").replace(/\/$/, "");

/** Filled in by AuthProvider; the client asks these for the token and on 401. */
export const authHooks = {
  getAccessToken: async (): Promise<string | null> => null,
  onUnauthorized: async (): Promise<boolean> => false,
};

export const api = new PosClient({
  baseUrl: API_URL,
  getAccessToken: () => authHooks.getAccessToken(),
  onUnauthorized: () => authHooks.onUnauthorized(),
});

/** Client without auth, for public endpoints before sign-in. */
export const publicApi = new PosClient({ baseUrl: API_URL, getAccessToken: () => null });

/** fetch() rejects with TypeError when the network/server is unreachable. */
export function isNetworkError(e: unknown): boolean {
  if (e instanceof ApiError) return false;
  return e instanceof TypeError || (typeof navigator !== "undefined" && navigator.onLine === false);
}

/** Should an offline-safe write (sale) be retried later? Never for 4xx except 401. */
export function isRetryable(e: unknown): boolean {
  if (e instanceof ApiError) return e.status === 401 || e.status === 408 || e.status === 429 || e.status >= 500;
  // Network errors, and non-JSON error pages from proxies (SyntaxError while parsing).
  return true;
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    const b = e.body;
    if (b.error === "plan_limit") return planLimitText(b.limit, b.max);
    if (b.message) return b.field ? `${b.message} (${b.field})` : b.message;
    switch (b.error) {
      case "unauthorized":
        return "Your session has expired. Please sign in again.";
      case "forbidden":
        return "You don't have permission to do that.";
      case "not_found":
        return "Not found.";
      case "conflict":
        return "That conflicts with existing data.";
      case "invalid":
        return b.field ? `Invalid value for ${b.field}.` : "Some values are invalid.";
      default:
        return `Server error (${e.status}).`;
    }
  }
  if (isNetworkError(e)) return "Can't reach the server. Check the connection.";
  if (e instanceof Error) return e.message;
  return String(e);
}

export function planLimitText(limit?: string, max?: number): string {
  const what = limit ? limitName(limit) : "";
  if (what && max != null) return `${what}: your plan allows up to ${max}. Upgrade to Pro for no limit.`;
  return what ? `${what}: you've reached your plan's limit. Upgrade to Pro to add more.` : "You've reached your plan limit. Upgrade to Pro to continue.";
}

export const isPlanLimit = (e: unknown): e is ApiError => e instanceof ApiError && e.body.error === "plan_limit";

/** RFC 4122 v4; crypto.randomUUID needs a secure context, so fall back to getRandomValues. */
export function uuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
