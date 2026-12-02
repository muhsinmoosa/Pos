// Restaurant helpers: labels, polling while a screen is focused, ticket age.
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useFocusEffect } from "expo-router";
import type {
  FoodType,
  KOTStatus,
  OnlineStatus,
  PaymentMethod,
  RestaurantOrder,
  RestaurantOrderStatus,
  RestaurantOrderType,
} from "@pos/api-client";
import { colors } from "../../theme";

export const orderTypeLabel: Record<RestaurantOrderType, string> = {
  dine_in: "Dine-in",
  takeaway: "Takeaway",
  delivery: "Delivery",
  online: "Online",
};

export const orderStatusLabel: Record<RestaurantOrderStatus, string> = {
  open: "Running",
  billed: "Billed",
  paid: "Paid",
  cancelled: "Cancelled",
};

export const kotStatusLabel: Record<KOTStatus, string> = {
  new: "New",
  preparing: "Preparing",
  ready: "Ready",
  served: "Served",
  cancelled: "Cancelled",
};

export const kotTone = (st: KOTStatus): "neutral" | "warning" | "success" | "danger" =>
  st === "ready" ? "success" : st === "preparing" ? "warning" : st === "cancelled" ? "danger" : "neutral";

export const onlineStatusLabel: Record<OnlineStatus, string> = {
  placed: "New",
  accepted: "Accepted",
  ready: "Ready",
  dispatched: "Dispatched",
  completed: "Completed",
  cancelled: "Rejected",
};

export const methodLabel: Record<PaymentMethod | "online", string> = {
  cash: "Cash",
  card: "Card",
  upi: "UPI",
  other: "Other",
  account: "On account",
  points: "Points",
  voucher: "Voucher",
  online: "Paid online",
};

export const channelLabel = (c: string) =>
  ({ pos: "POS", dine_in: "Dine-in", takeaway: "Takeaway", delivery: "Delivery", swiggy: "Swiggy", zomato: "Zomato" })[c] ??
  c.charAt(0).toUpperCase() + c.slice(1).replace(/_/g, " ");

/** Platform badge colours (Swiggy orange, Zomato red). */
export const platformColor = (p: string) =>
  ({ swiggy: "#FC8019", zomato: "#E23744" })[p.toLowerCase()] ?? colors.primary;

export const foodColor: Record<FoodType, string> = { veg: "#15803D", non_veg: "#B91C1C", egg: "#CA8A04" };

/** "Table 4", "Takeaway #12", "SW-778"… */
export function orderTitle(o: Pick<RestaurantOrder, "type" | "table" | "number" | "online" | "customer">): string {
  if (o.type === "dine_in" && o.table) return o.table.name;
  if (o.type === "online" && o.online) return `${channelLabel(o.online.platform)} ${o.online.platformOrderId}`;
  const who = o.customer?.name ? ` · ${o.customer.name}` : "";
  return `${orderTypeLabel[o.type]} #${o.number}${who}`;
}

/** Whole minutes since an RFC 3339 time. */
export const minutesSince = (iso: string, now = Date.now()) => Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60000));

export function ageLabel(mins: number): string {
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)} h ${mins % 60} min`;
}

/** Re-renders every `ms` (for timers on screen). */
export function useNow(ms = 15000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * Runs `fn` when the screen gains focus and then every `ms` while it is focused and the app is in the foreground.
 * Returns a manual refresh.
 */
export function usePolling(fn: () => Promise<void> | void, ms: number): () => void {
  const ref = useRef(fn);
  ref.current = fn;
  const busy = useRef(false);
  const again = useRef(false);
  const tick = useCallback(async () => {
    // One request at a time; a call meanwhile runs once more afterwards (e.g. filters changed).
    if (busy.current) {
      again.current = true;
      return;
    }
    busy.current = true;
    try {
      do {
        again.current = false;
        try {
          await ref.current();
        } catch {
          // The screen shows its own errors.
        }
      } while (again.current);
    } finally {
      busy.current = false;
    }
  }, []);
  useFocusEffect(
    useCallback(() => {
      tick();
      const t = setInterval(() => {
        if (AppState.currentState === "active") tick();
      }, ms);
      const sub = AppState.addEventListener("change", (st) => {
        if (st === "active") tick();
      });
      return () => {
        clearInterval(t);
        sub.remove();
      };
    }, [tick, ms]),
  );
  return tick;
}

/** Percent text ("10", "12.5") → basis points; NaN for bad input. */
export function parsePercentBps(text: string): number {
  const n = Number(text.replace(",", ".").replace("%", "").trim());
  if (!Number.isFinite(n) || n < 0 || n > 100) return NaN;
  return Math.round(n * 100);
}
