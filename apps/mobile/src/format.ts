import { formatMoney, parseMoney, toMoneyInput, type Unit } from "@pos/api-client";

export { formatMoney, parseMoney, toMoneyInput };

/** Quantities have up to 3 decimals. */
export function roundQty(q: number): number {
  return Math.round(q * 1000) / 1000;
}

export const isWeighed = (unit: Unit) => unit !== "each";

export function formatQty(q: number, unit?: Unit): string {
  const s = String(roundQty(q));
  return unit && unit !== "each" ? `${s} ${unit}` : s;
}

export function parseQty(text: string): number {
  const n = Number(text.replace(",", ".").trim());
  return Number.isFinite(n) ? roundQty(n) : NaN;
}

export function formatPercentBps(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** YYYY-MM-DD in local time. */
export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return localDate(new Date(y, m - 1, d + days));
}
