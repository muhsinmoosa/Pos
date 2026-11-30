import { Alert } from "react-native";
import { ApiError } from "@pos/api-client";

/** True when the request never reached the server (offline, DNS, timeout, refused). */
export function isNetworkError(e: unknown): boolean {
  if (e instanceof ApiError) return false;
  if (e instanceof TypeError) return true; // fetch() rejects with TypeError("Network request failed")
  const msg = e instanceof Error ? e.message : String(e);
  return /network request failed|network error|failed to fetch|timed? ?out|aborted/i.test(msg);
}

/**
 * True when we did not get a definitive answer from the API (offline, or a token refresh /
 * response that failed before an API error body arrived). Safe to retry with the same id.
 */
export function isTransient(e: unknown): boolean {
  return !(e instanceof ApiError);
}

export function isPlanLimit(e: unknown): e is ApiError {
  return e instanceof ApiError && e.isPlanLimit;
}

const limitNames: Record<string, string> = { stores: "stores", active_products: "active products" };

export function planLimitMessage(e: ApiError): string {
  const what = limitNames[e.body.limit ?? ""] ?? "items";
  const max = e.body.max != null ? `${e.body.max} ${what}` : `its ${what} limit`;
  return `The Free plan allows ${max}. Upgrade to Pro for unlimited stores and products.`;
}

export function errorMessage(e: unknown): string {
  if (isNetworkError(e)) return "You appear to be offline. Check the connection and try again.";
  if (e instanceof ApiError) {
    if (e.isPlanLimit) return planLimitMessage(e);
    const field = e.body.field ? ` (${e.body.field})` : "";
    switch (e.body.error) {
      case "forbidden":
        return "You don't have permission to do that.";
      case "not_found":
        return e.body.message || "Not found.";
      case "unauthorized":
        return "Your session expired. Please sign in again.";
      default:
        return (e.body.message || e.body.error || "Something went wrong") + field;
    }
  }
  return e instanceof Error ? e.message : String(e);
}

/** Show an error; plan limits get an "Upgrade to Pro" notice (payments are not available yet). */
export function showError(e: unknown, title = "Something went wrong") {
  if (isPlanLimit(e)) {
    Alert.alert("Upgrade to Pro", `${planLimitMessage(e)}\n\nOnline upgrades are coming soon — contact support to switch plans.`);
    return;
  }
  Alert.alert(title, errorMessage(e));
}
