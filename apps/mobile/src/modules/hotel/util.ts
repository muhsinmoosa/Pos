import { ApiError, type Housekeeping, type PaymentMethod, type ReservationStatus } from "@pos/api-client";
import { localDate, shiftDate } from "../../format";
import { colors } from "../../theme";

/** Today's date (YYYY-MM-DD) at the property, which may be in another time zone than the phone. */
export function propertyToday(timezone?: string): string {
  if (timezone) {
    try {
      // en-CA formats as YYYY-MM-DD.
      const s = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    } catch {
      // Intl without time zones: fall back to the phone's date.
    }
  }
  return localDate();
}

export const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(`${s}T00:00:00`).getTime());

/** Nights between two YYYY-MM-DD dates. */
export function nightsBetween(from: string, to: string): number {
  if (!isDate(from) || !isDate(to)) return 0;
  const [a, b] = [from, to].map((d) => {
    const [y, m, day] = d.split("-").map(Number);
    return Date.UTC(y, m - 1, day);
  });
  return Math.round((b - a) / 86_400_000);
}

export { shiftDate };

/** "2026-11-30" → "Mon 30 Nov" */
export function formatDay(date: string): string {
  if (!isDate(date)) return date;
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

export const statusLabel: Record<ReservationStatus, string> = {
  confirmed: "Confirmed",
  checked_in: "In house",
  checked_out: "Checked out",
  cancelled: "Cancelled",
  no_show: "No-show",
};

export const statusTone = (s: ReservationStatus): "neutral" | "success" | "warning" | "danger" =>
  s === "checked_in" ? "success" : s === "confirmed" ? "neutral" : s === "checked_out" ? "warning" : "danger";

export const housekeepingLabel: Record<Housekeeping, string> = { clean: "Clean", dirty: "Dirty", inspected: "Inspected" };

export const housekeepingColor: Record<Housekeeping, { bg: string; fg: string }> = {
  dirty: { bg: "#FEE2E2", fg: colors.danger },
  clean: { bg: colors.successBg, fg: colors.success },
  inspected: { bg: "#DBEAFE", fg: "#1D4ED8" },
};

export const METHODS: readonly PaymentMethod[] = ["cash", "card", "upi", "other"];
export const methodLabel: Record<PaymentMethod, string> = { cash: "Cash", card: "Card", upi: "UPI", other: "Other" };

/** Check-out refused because the bill is not settled (422, field "balance"). */
export const isBalanceError = (e: unknown) => e instanceof ApiError && e.status === 422 && e.body.field === "balance";
export const isConflict = (e: unknown) => e instanceof ApiError && e.status === 409;
