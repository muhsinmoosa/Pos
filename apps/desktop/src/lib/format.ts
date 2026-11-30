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

// Hotel nights are "YYYY-MM-DD" strings; do the arithmetic in UTC so time zones and DST never shift a day.
const parseDay = (d: string) => {
  const [y, m, day] = d.split("-").map(Number);
  return Date.UTC(y, (m || 1) - 1, day || 1);
};

/** "2026-03-30" + 3 → "2026-04-02" */
export function addDays(day: string, n: number): string {
  return new Date(parseDay(day) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Nights between arrival and departure (departure − arrival). */
export const nightsBetween = (from: string, to: string) => Math.round((parseDay(to) - parseDay(from)) / 86_400_000);

/** "2026-03-30" → "Mon, 30 Mar" (or with the year when asked). */
export function shortDay(day: string, withYear = false): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: withYear ? "numeric" : undefined,
      timeZone: "UTC",
    }).format(new Date(parseDay(day)));
  } catch {
    return day;
  }
}
