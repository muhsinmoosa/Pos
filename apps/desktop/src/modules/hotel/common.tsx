import { ApiError, type BookingSource, type Housekeeping, type ReservationStatus } from "@pos/api-client";
import { ErrorBanner } from "../../components/Notices";
import { errorMessage, isPlanLimit } from "../../lib/api";
import { isoDate, money } from "../../lib/format";
import { useSession } from "../../lib/session";

export const statusLabel: Record<ReservationStatus, string> = {
  confirmed: "Confirmed",
  checked_in: "In house",
  checked_out: "Checked out",
  cancelled: "Cancelled",
  no_show: "No-show",
};

export const statusTone: Record<ReservationStatus, string> = {
  confirmed: "",
  checked_in: "ok",
  checked_out: "",
  cancelled: "danger",
  no_show: "warn",
};

export const hkLabel: Record<Housekeeping, string> = { clean: "Clean", dirty: "Dirty", inspected: "Inspected" };

export const sourceLabel: Record<BookingSource, string> = {
  walk_in: "Walk-in",
  phone: "Phone",
  email: "Email",
  website: "Website",
  ota: "Online travel agent",
  other: "Other",
};

export function StatusBadge({ status }: { status: ReservationStatus }) {
  return <span className={`badge ${statusTone[status]}`}>{statusLabel[status]}</span>;
}

/** The current property, today's hotel date in its time zone, and money in the business currency. */
export function useHotel() {
  const s = useSession();
  const today = isoDate(new Date(), s.store?.timezone);
  return { ...s, sid: s.store?.id ?? "", bid: s.business?.id ?? "", today, m: (v: number) => money(v, s.currency) };
}

/** Percent from basis points with one decimal place: 7350 → "73.5%". */
export const bpsPct = (bps: number) => `${(bps / 100).toFixed(1).replace(/\.0$/, "")}%`;

export function NoProperty() {
  return <div className="empty">Select a property.</div>;
}

/** 409 from booking/assigning: "room taken" (a given room) or "no room free" (the type), else the usual text. */
export function hotelErrorText(e: unknown): string {
  if (e instanceof ApiError && e.status === 409) {
    return e.body.field === "roomId"
      ? "Room taken: that room is booked for some of these nights. Pick another room or leave it unassigned."
      : "No room free: no room of this type is free for every night of the stay.";
  }
  return errorMessage(e);
}

export function HotelError({ error }: { error: unknown }) {
  if (!error) return null;
  if (isPlanLimit(error)) return <ErrorBanner error={error} />;
  return (
    <div className="banner error" role="alert">
      {hotelErrorText(error)}
    </div>
  );
}

/** Amount (minor units) in a 422 "balance" refusal of check-out: > 0 the guest owes, < 0 overpaid; null if not one. */
export function checkoutBalance(e: unknown): number | null {
  if (!(e instanceof ApiError) || e.status !== 422 || e.body.field !== "balance") return null;
  const m = /(owes|overpaid)\D*(\d+)/.exec(e.body.message ?? "");
  if (!m) return 0;
  return m[1] === "owes" ? Number(m[2]) : -Number(m[2]);
}
