import {
  ApiError,
  type FoodType,
  type KOTStatus,
  type OnlineConnection,
  type OnlineStatus,
  type PaymentMethod,
  type RestaurantOrder,
  type RestaurantOrderStatus,
  type RestaurantOrderType,
} from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { isoDate, money } from "../../lib/format";
import { useSession } from "../../lib/session";

/** The current outlet, today in its time zone, money in the business currency and what the user may do here. */
export function useOutlet() {
  const s = useSession();
  const { can } = s;
  const has = (r: string) => can.roles.has(r);
  const today = isoDate(new Date(), s.store?.timezone);
  return {
    ...s,
    sid: s.store?.id ?? "",
    bid: s.business?.id ?? "",
    tz: s.store?.timezone,
    today,
    m: (v: number) => money(v, s.currency),
    perm: {
      /** Open orders, add items, send KOT, print bills (waiter, biller, manager, owner/admin). */
      take: can.manager || has("waiter") || has("biller"),
      /** Payments, discounts, reopen a bill (biller, manager, owner/admin). */
      settle: can.manager || has("biller"),
      /** Void sent items, cancel orders (manager, owner/admin). */
      void: can.manager,
      /** Kitchen display (kitchen, manager, owner/admin). */
      cook: can.manager || has("kitchen"),
      /** Tables, ingredient stock, dish switches, online channels (manager, owner/admin). */
      runOutlet: can.manager,
      /** Menu, recipes, ingredients, online connections (owner/admin). */
      admin: can.admin,
    },
  };
}

export function NoOutlet() {
  return <div className="empty">Select an outlet.</div>;
}

export const typeLabel: Record<RestaurantOrderType, string> = {
  dine_in: "Dine-in",
  takeaway: "Takeaway",
  delivery: "Delivery",
  online: "Online",
};

export const statusLabel: Record<RestaurantOrderStatus, string> = {
  open: "Running",
  billed: "Billed",
  paid: "Paid",
  cancelled: "Cancelled",
};

const statusTone: Record<RestaurantOrderStatus, string> = { open: "", billed: "warn", paid: "ok", cancelled: "danger" };

export function OrderStatusBadge({ order }: { order: RestaurantOrder }) {
  if (order.online && order.status === "open")
    return <span className={`badge ${onlineTone[order.online.status]}`}>{onlineLabel[order.online.status]}</span>;
  return <span className={`badge ${statusTone[order.status]}`}>{statusLabel[order.status]}</span>;
}

export const kotLabel: Record<KOTStatus, string> = {
  new: "New",
  preparing: "Preparing",
  ready: "Ready",
  served: "Served",
  cancelled: "Cancelled",
};
export const kotTone: Record<KOTStatus, string> = { new: "warn", preparing: "", ready: "ok", served: "", cancelled: "danger" };

export const onlineLabel: Record<OnlineStatus, string> = {
  placed: "New",
  accepted: "Accepted",
  ready: "Ready",
  dispatched: "Dispatched",
  completed: "Completed",
  cancelled: "Cancelled",
};
const onlineTone: Record<OnlineStatus, string> = {
  placed: "warn",
  accepted: "",
  ready: "ok",
  dispatched: "ok",
  completed: "",
  cancelled: "danger",
};

export const payLabel: Record<PaymentMethod | "online", string> = { cash: "Cash", card: "Card", upi: "UPI", other: "Other", account: "On account", points: "Points", voucher: "Voucher", online: "Paid online" };

export const platformName = (p: string) => (p ? p.charAt(0).toUpperCase() + p.slice(1) : "Online");

/** "Swiggy" orange / "Zomato" red badge (other platforms grey). */
export function PlatformBadge({ platform }: { platform: string }) {
  return <span className={`badge plat plat-${platform.toLowerCase()}`}>{platformName(platform)}</span>;
}

/** Where an order is: table name, or takeaway/delivery/platform. */
export function orderPlace(o: RestaurantOrder): string {
  if (o.type === "dine_in") return o.table ? `Table ${o.table.name}` : "Dine-in";
  if (o.type === "online") return platformName(o.channel);
  return typeLabel[o.type] + (o.customer.name ? ` · ${o.customer.name}` : "");
}

const foodLabel: Record<FoodType, string> = { veg: "Veg", non_veg: "Non-veg", egg: "Egg" };

/** Indian menu marking: green dot = veg, red = non-veg, yellow = egg. */
export function FoodDot({ type }: { type: FoodType }) {
  return <i className={`food-dot food-${type}`} title={foodLabel[type]} aria-label={foodLabel[type]} />;
}

export const FOOD_TYPES: { id: FoodType; label: string }[] = [
  { id: "veg", label: "Veg" },
  { id: "non_veg", label: "Non-veg" },
  { id: "egg", label: "Egg" },
];

/** Percent text → basis points ("12.5" → 1250); NaN for bad input. */
export function pctToBps(text: string): number {
  const n = Number(text.trim().replace("%", ""));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 100) : NaN;
}

/**
 * The outlet's online ordering connections; null when the server runs without online ordering (the routes answer
 * 404), so the screens hide everything about it.
 */
export function useOnlineConnections(sid: string) {
  return useQuery({
    queryKey: ["restaurant", "online", "connections", sid],
    enabled: !!sid,
    staleTime: 30_000,
    retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2,
    queryFn: async (): Promise<OnlineConnection[] | null> => {
      try {
        return await api.restaurant.onlineConnections(sid);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
  });
}

/** Short beep (Web Audio) for new kitchen tickets and online orders. Silent if audio is blocked. */
export function beep(freq = 880, seconds = 0.5) {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.18, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + seconds);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + seconds);
    osc.onended = () => void ctx.close();
  } catch {
    /* no audio: the screen still shows it */
  }
}

/** Beeps when an id shows up that wasn't in the previous list (not on the first load). */
export function useBeepOnNew(ids: string[] | undefined, freq?: number) {
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!ids) return;
    const prev = seen.current;
    if (prev && ids.some((id) => !prev.has(id))) beep(freq);
    seen.current = new Set(ids);
  }, [ids, freq]);
}

/** Re-renders every `ms` (timers on tickets and tables). */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  const tick = useCallback(() => setNow(Date.now()), []);
  useEffect(() => {
    const t = setInterval(tick, ms);
    return () => clearInterval(t);
  }, [ms, tick]);
  return now;
}
