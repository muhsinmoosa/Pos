// Persistent queue of restaurant actions that could not be sent because the device was offline: opening an order,
// adding lines and sending KOTs. Their IDs (order id, line ids, KOT requestId) are made on the device, so replaying
// them is idempotent on the server. Same idea as ../retail/outbox.ts; replayed strictly in order.
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import { ApiError, type OrderLineInput, type RestaurantOrder, type RestaurantOrderInput, type Table } from "@pos/api-client";
import { api } from "../../api";
import { errorMessage, isTransient } from "../../errors";
import { getJSON, setJSON } from "../../storage";

const KEY = "pos.restaurantOutbox";

/** What a queued line looks like on screen until it is synced. */
export interface QueuedLinePreview {
  name: string;
  quantity: number;
  unitPrice: number;
  /** Variant / add-ons / course / seat, already worded. */
  detail: string;
  course: number;
}

export type RestaurantAction =
  | { kind: "createOrder"; order: RestaurantOrderInput & { id: string }; table: Table | null }
  | { kind: "addLines"; orderId: string; lines: (OrderLineInput & { id: string })[]; preview: QueuedLinePreview[] }
  | { kind: "sendKOT"; orderId: string; course?: number; requestId: string };

export interface RestaurantOutboxEntry {
  /** Client ID of the action (the order id, the first line id or the requestId). */
  id: string;
  storeId: string;
  action: RestaurantAction;
  queuedAt: string;
  attempts: number;
  /** Set when the server rejected the action (not a network problem). It stays until discarded. */
  error?: string;
}

let entries: RestaurantOutboxEntry[] = [];
let loaded = false;
let flushing: Promise<void> | null = null;
const listeners = new Set<() => void>();
const synced = new Set<(orderId: string, order: RestaurantOrder | null) => void>();

function emit() {
  listeners.forEach((l) => l());
}

async function persist() {
  await setJSON(KEY, entries);
  emit();
}

async function load() {
  if (loaded) return;
  entries = (await getJSON<RestaurantOutboxEntry[]>(KEY)) ?? [];
  loaded = true;
  emit();
}

export const orderIdOf = (a: RestaurantAction) => (a.kind === "createOrder" ? a.order.id : a.orderId);
const actionId = (a: RestaurantAction) =>
  a.kind === "createOrder" ? a.order.id : a.kind === "addLines" ? a.lines[0]?.id ?? "" : a.requestId;

export async function enqueue(storeId: string, action: RestaurantAction) {
  await load();
  const id = actionId(action);
  if (entries.some((e) => e.id === id)) return;
  entries = [...entries, { id, storeId, action, queuedAt: new Date().toISOString(), attempts: 0 }];
  await persist();
}

export async function discard(id: string) {
  entries = entries.filter((e) => e.id !== id);
  await persist();
}

export function retryFailed() {
  entries = entries.map((e) => ({ ...e, error: undefined }));
  persist().then(() => flushRestaurantOutbox());
}

/** True while this order has actions waiting: later actions on it must queue behind them to keep the order. */
export const hasQueued = (storeId: string, orderId: string) =>
  entries.some((e) => e.storeId === storeId && orderIdOf(e.action) === orderId);

async function replay(e: RestaurantOutboxEntry): Promise<RestaurantOrder | null> {
  const a = e.action;
  switch (a.kind) {
    case "createOrder":
      return api.restaurant.createOrder(e.storeId, a.order);
    case "addLines":
      return api.restaurant.addLines(e.storeId, a.orderId, a.lines);
    case "sendKOT":
      try {
        return await api.restaurant.sendKOT(e.storeId, a.orderId, { course: a.course, requestId: a.requestId });
      } catch (err) {
        // Nothing new to send (an earlier send took the lines): done.
        if (err instanceof ApiError && err.status === 422) return null;
        throw err;
      }
  }
}

/** Replay queued actions in order. Stops at the first network error; server rejections are parked. */
export function flushRestaurantOutbox(): Promise<void> {
  if (!flushing) {
    flushing = (async () => {
      await load();
      for (const entry of [...entries]) {
        if (entry.error) continue;
        try {
          const order = await replay(entry);
          entries = entries.filter((e) => e.id !== entry.id);
          await persist();
          synced.forEach((l) => l(orderIdOf(entry.action), order));
        } catch (e) {
          if (isTransient(e)) break;
          const retryable = e instanceof ApiError && (e.status >= 500 || e.status === 401);
          entries = entries.map((x) =>
            x.id === entry.id ? { ...x, attempts: x.attempts + 1, error: retryable ? undefined : errorMessage(e) } : x,
          );
          await persist();
          if (retryable) break;
        }
      }
    })().finally(() => {
      flushing = null;
    });
  }
  return flushing;
}

/** Called after each replayed action (order is null when the server had nothing to return). */
export function onRestaurantSynced(l: (orderId: string, order: RestaurantOrder | null) => void) {
  synced.add(l);
  return () => {
    synced.delete(l);
  };
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useRestaurantOutbox(storeId?: string | null): RestaurantOutboxEntry[] {
  const all = useSyncExternalStore(subscribe, () => entries);
  return storeId ? all.filter((e) => e.storeId === storeId) : all;
}

/** An order opened offline, as far as the device knows it (shown until the server has it). */
export function localOrder(storeId: string, orderId: string): RestaurantOrder | null {
  const e = entries.find((x) => x.storeId === storeId && x.action.kind === "createOrder" && x.action.order.id === orderId);
  if (!e || e.action.kind !== "createOrder") return null;
  const { order: o, table } = e.action;
  return {
    id: o.id,
    storeId,
    number: 0,
    orderNo: "",
    type: o.type,
    channel: "pos",
    table,
    covers: o.covers ?? 0,
    status: "open",
    customerId: null,
    customer: { name: o.customer?.name ?? "", phone: o.customer?.phone ?? "", address: o.customer?.address ?? "", taxId: "", region: "" },
    note: o.note ?? "",
    discountBps: 0,
    subtotal: 0,
    discount: 0,
    tax: 0,
    chargesTotal: 0,
    charges: [],
    serviceChargeBps: 0,
    roundOff: 0,
    total: 0,
    paid: 0,
    change: 0,
    tips: 0,
    pointsEarned: 0,
    refunded: 0,
    refunds: [],
    balance: 0,
    invoiceNo: "",
    sellerRegion: "",
    placeOfSupply: "",
    interRegion: false,
    taxSummary: [],
    parentId: null,
    mergedInto: null,
    checks: [],
    pendingGuestLines: 0,
    cancelReason: "",
    waiterName: "",
    lines: [],
    kots: [],
    payments: [],
    online: null,
    createdAt: e.queuedAt,
    billedAt: null,
    closedAt: null,
  };
}

let started = false;
/**
 * Retry in the background: on reconnect, when the app comes to the foreground, and every 30 s. Started by the
 * restaurant screens (idempotent), so queued actions also go out after an app restart once Tables or an order opens.
 */
export function startRestaurantOutbox() {
  if (started) return;
  started = true;
  load().then(() => flushRestaurantOutbox());
  NetInfo.addEventListener((s) => {
    if (s.isConnected && s.isInternetReachable !== false && entries.length) flushRestaurantOutbox();
  });
  AppState.addEventListener("change", (s) => {
    if (s === "active" && entries.length) flushRestaurantOutbox();
  });
  setInterval(() => {
    if (entries.some((e) => !e.error)) flushRestaurantOutbox();
  }, 30_000);
}
