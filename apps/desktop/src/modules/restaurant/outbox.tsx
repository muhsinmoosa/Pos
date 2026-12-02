import { ApiError, type OrderLineInput, type RestaurantOrderInput } from "@pos/api-client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { api, errorMessage, isRetryable, uuid } from "../../lib/api";
import { readJSON, writeJSON } from "../../lib/storage";

// Persistent outbox for order taking while the server can't be reached (same pattern as retail's sales outbox).
// Every action carries client UUIDs (the order's id, each line's id, the KOT send's requestId) and the server treats
// them idempotently, so replaying is always safe. Actions replay in order; 4xx errors (except 401/408/429) stop that
// order's actions and mark them failed for a manager to review.

export type RestaurantAction =
  | { kind: "create"; order: RestaurantOrderInput & { id: string } }
  | { kind: "lines"; orderId: string; lines: (OrderLineInput & { id: string })[] }
  | { kind: "kot"; orderId: string; course?: number; requestId: string };

export interface ActionEntry {
  key: string;
  storeId: string;
  action: RestaurantAction;
  queuedAt: string;
  attempts: number;
  lastError?: string;
  failed?: boolean;
}

const KEY = "pos.restaurant.outbox";
let entries: ActionEntry[] = readJSON<ActionEntry[]>(KEY, []);
const listeners = new Set<() => void>();

function set(next: ActionEntry[]) {
  entries = next;
  writeJSON(KEY, entries);
  listeners.forEach((l) => l());
}

window.addEventListener("storage", (e) => {
  if (e.key === KEY) {
    entries = readJSON<ActionEntry[]>(KEY, []);
    listeners.forEach((l) => l());
  }
});

export const orderOf = (a: RestaurantAction) => (a.kind === "create" ? a.order.id : a.orderId);

export const restaurantOutbox = {
  all: () => entries,
  enqueue(storeId: string, action: RestaurantAction, error?: string) {
    const key = uuid();
    set([...entries, { key, storeId, action, queuedAt: new Date().toISOString(), attempts: 1, lastError: error }]);
  },
  /** Whether an order has actions waiting (later actions on it must queue behind them). */
  pending: (orderId: string) => entries.some((e) => orderOf(e.action) === orderId),
  discard(key: string) {
    set(entries.filter((e) => e.key !== key));
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

/** True for errors that mean "the server wasn't reached" (queue and retry), not "the server said no". */
export const isOffline = (e: unknown) => !(e instanceof ApiError) || isRetryable(e);

async function send(e: ActionEntry) {
  const a = e.action;
  if (a.kind === "create") return api.restaurant.createOrder(e.storeId, a.order);
  if (a.kind === "lines") return api.restaurant.addLines(e.storeId, a.orderId, a.lines);
  try {
    return await api.restaurant.sendKOT(e.storeId, a.orderId, { course: a.course, requestId: a.requestId });
  } catch (err) {
    // Sent by another till meanwhile: nothing new is fine.
    if (err instanceof ApiError && err.status === 422 && err.body.field === "lines") return;
    throw err;
  }
}

let flushing = false;

/** Replays queued actions in order. Returns how many went through. */
export async function flushRestaurantOutbox(): Promise<number> {
  if (flushing) return 0;
  flushing = true;
  let n = 0;
  const blocked = new Set<string>();
  try {
    for (const entry of entries.filter((e) => !e.failed)) {
      const oid = orderOf(entry.action);
      if (blocked.has(oid)) continue;
      try {
        await send(entry);
        n++;
        set(entries.filter((e) => e.key !== entry.key));
      } catch (err) {
        const retry = isRetryable(err);
        blocked.add(oid);
        set(entries.map((e) => (e.key === entry.key ? { ...e, attempts: e.attempts + 1, lastError: errorMessage(err), failed: !retry } : e)));
        if (retry && !(err instanceof ApiError)) break;
      }
    }
  } finally {
    flushing = false;
  }
  return n;
}

let started = false;
/** Background replay: every 15 s, and when the browser reports it's back online. */
export function startRestaurantOutbox(onSynced?: () => void) {
  if (started) return;
  started = true;
  const run = async () => {
    if (entries.some((e) => !e.failed) && (await flushRestaurantOutbox()) > 0) onSynced?.();
  };
  setInterval(run, 15_000);
  window.addEventListener("online", () => void run());
  void run();
}

export function useRestaurantOutbox() {
  return useSyncExternalStore(restaurantOutbox.subscribe, restaurantOutbox.all);
}

/** Top-bar notice: actions waiting to sync (with a retry), and a sign-out warning while any are queued. */
export function RestaurantOutboxStatus() {
  const list = useRestaurantOutbox();
  const qc = useQueryClient();
  useEffect(() => startRestaurantOutbox(() => void qc.invalidateQueries({ queryKey: ["restaurant"] })), [qc]);
  if (!list.length) return null;
  const failed = list.filter((e) => e.failed).length;
  return (
    <button
      className={`badge ${failed ? "danger" : "warn"}`}
      title={list.map((e) => `${e.action.kind}: ${e.lastError ?? "waiting"}`).join("\n")}
      onClick={() => void flushRestaurantOutbox()}
    >
      {list.length} order action{list.length === 1 ? "" : "s"} to sync{failed ? ` (${failed} failed)` : ""}
    </button>
  );
}

export const restaurantOutboxWarning = () =>
  entries.length ? `${entries.length} order action(s) haven't reached the server yet. Sign out anyway?` : null;
