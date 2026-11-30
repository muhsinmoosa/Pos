// Persistent queue of sales that could not be sent because the device was offline.
// Sale IDs are made on the device, so re-sending is idempotent on the server.
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import { ApiError, type Sale, type SaleInput } from "@pos/api-client";
import { api } from "../../api";
import { isTransient, errorMessage } from "../../errors";
import { getJSON, keys, setJSON } from "../../storage";

export interface OutboxEntry {
  storeId: string;
  sale: SaleInput;
  /** Shown in the Sales list until synced. */
  receiptPreview: { total: number; items: number };
  queuedAt: string;
  attempts: number;
  /** Set when the server rejected the sale (not a network problem). It stays until discarded. */
  error?: string;
}

let entries: OutboxEntry[] = [];
let loaded = false;
let flushing: Promise<void> | null = null;
const listeners = new Set<() => void>();
const synced = new Set<(sale: Sale) => void>();

function emit() {
  listeners.forEach((l) => l());
}

async function persist() {
  await setJSON(keys.outbox, entries);
  emit();
}

async function load() {
  if (loaded) return;
  entries = (await getJSON<OutboxEntry[]>(keys.outbox)) ?? [];
  loaded = true;
  emit();
}

export async function enqueueSale(storeId: string, sale: SaleInput, preview: OutboxEntry["receiptPreview"]) {
  await load();
  if (entries.some((e) => e.sale.id === sale.id)) return;
  entries = [...entries, { storeId, sale, receiptPreview: preview, queuedAt: new Date().toISOString(), attempts: 0 }];
  await persist();
}

export async function discard(saleId: string) {
  entries = entries.filter((e) => e.sale.id !== saleId);
  await persist();
}

export function retryFailed() {
  entries = entries.map((e) => ({ ...e, error: undefined }));
  persist().then(() => flushOutbox());
}

/** Send queued sales in order. Stops at the first network error; server rejections are parked. */
export function flushOutbox(): Promise<void> {
  if (!flushing) {
    flushing = (async () => {
      await load();
      for (const entry of [...entries]) {
        if (entry.error) continue;
        try {
          const sale = await api.retail.createSale(entry.storeId, entry.sale);
          entries = entries.filter((e) => e.sale.id !== entry.sale.id);
          await persist();
          synced.forEach((l) => l(sale));
        } catch (e) {
          if (isTransient(e)) break;
          const retryable = e instanceof ApiError && (e.status >= 500 || e.status === 401);
          entries = entries.map((x) =>
            x.sale.id === entry.sale.id
              ? { ...x, attempts: x.attempts + 1, error: retryable ? undefined : errorMessage(e) }
              : x,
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

export function onSaleSynced(l: (sale: Sale) => void) {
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

export function useOutbox(storeId?: string | null): OutboxEntry[] {
  const all = useSyncExternalStore(subscribe, () => entries);
  return storeId ? all.filter((e) => e.storeId === storeId) : all;
}

let started = false;
/** Retry in the background: on reconnect, when the app comes to the foreground, and every 30 s. */
export function startOutboxWorker() {
  if (started) return;
  started = true;
  load().then(() => flushOutbox());
  NetInfo.addEventListener((s) => {
    if (s.isConnected && s.isInternetReachable !== false && entries.length) flushOutbox();
  });
  AppState.addEventListener("change", (s) => {
    if (s === "active" && entries.length) flushOutbox();
  });
  setInterval(() => {
    if (entries.some((e) => !e.error)) flushOutbox();
  }, 30_000);
}
