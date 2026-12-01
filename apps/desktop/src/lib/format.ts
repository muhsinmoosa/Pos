import { formatMoney } from "@pos/api-client";
import type { Unit } from "@pos/api-client";

export const money = (minor: number, currency: string) => formatMoney(minor, currency);

/** Units sold by weight/volume accept decimals (up to 3 places). */
export const isFractionalUnit = (u: Unit) => u === "kg" || u === "g" || u === "l" || u === "ml";

export const roundQty = (q: number) => Math.round(q * 1000) / 1000;

export function qty(q: number, unit?: Unit): string {
  const s = Number.isInteger(q) ? String(q) : roundQty(q).toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
  return unit && unit !== "each" ? `${s} ${unit}` : s;
}

export const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;

export function dateTime(iso: string, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString();
  }
}

/** YYYY-MM-DD for a date in the given IANA timezone (defaults to local). */
export function isoDate(d = new Date(), timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

export const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** Whole minutes since an ISO time (0 for times in the future). */
export const minutesSince = (iso: string, now = Date.now()) => Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
