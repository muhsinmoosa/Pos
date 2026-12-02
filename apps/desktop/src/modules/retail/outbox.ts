import { ApiError, type Sale, type SaleInput } from "@pos/api-client";
import { useSyncExternalStore } from "react";
import { api, errorMessage, isRetryable } from "../../lib/api";
import { readJSON, writeJSON } from "../../lib/storage";

// Persistent outbox for sales that couldn't reach the server. SaleInput carries a client UUID and the
// server treats it idempotently, so retrying is always safe. 4xx errors (except 401/408/429) are not retried:
// those entries move to "failed" for a manager to review.

export interface OutboxEntry {
  storeId: string;
  sale: SaleInput;
  queuedAt: string;
  attempts: number;
  lastError?: string;
  /** Set when the server rejected the sale for good. */
  failed?: boolean;
  /** What the till printed (its own estimate, no server snapshot), so the receipt can be printed again. */
  preview?: Sale;
}

const KEY = "pos.outbox";
let entries: OutboxEntry[] = readJSON<OutboxEntry[]>(KEY, []);
const listeners = new Set<() => void>();

function set(next: OutboxEntry[]) {
  entries = next;
  writeJSON(KEY, entries);
  listeners.forEach((l) => l());
}

window.addEventListener("storage", (e) => {
  if (e.key === KEY) {
    entries = readJSON<OutboxEntry[]>(KEY, []);
    listeners.forEach((l) => l());
  }
});

export const outbox = {
  all: () => entries,
  enqueue(storeId: string, sale: SaleInput, error?: string, preview?: Sale) {
    if (entries.some((e) => e.sale.id === sale.id)) return;
    set([...entries, { storeId, sale, queuedAt: new Date().toISOString(), attempts: 1, lastError: error, preview }]);
  },
  discard(id: string) {
    set(entries.filter((e) => e.sale.id !== id));
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

let flushing = false;

/** Try to send every pending sale. Returns the sales that were accepted. */
export async function flushOutbox(): Promise<Sale[]> {
  if (flushing) return [];
  flushing = true;
  const done: Sale[] = [];
  try {
    for (const entry of entries.filter((e) => !e.failed)) {
      try {
        const sale = await api.retail.createSale(entry.storeId, entry.sale);
        done.push(sale);
        set(entries.filter((e) => e.sale.id !== entry.sale.id));
      } catch (err) {
        const retry = isRetryable(err);
        set(
          entries.map((e) =>
            e.sale.id === entry.sale.id
              ? { ...e, attempts: e.attempts + 1, lastError: errorMessage(err), failed: !retry }
              : e,
          ),
        );
        // Server unreachable: stop this round, the rest would fail the same way.
        if (retry && !(err instanceof ApiError)) break;
      }
    }
  } finally {
    flushing = false;
  }
  return done;
}

let started = false;
/** Background retry loop: every 20 s, and when the browser reports it's back online. */
export function startOutboxSync(onSynced?: (sales: Sale[]) => void) {
  if (started) return;
  started = true;
  const run = async () => {
    if (entries.some((e) => !e.failed)) {
      const done = await flushOutbox();
      if (done.length) onSynced?.(done);
    }
  };
  setInterval(run, 20_000);
  window.addEventListener("online", () => void run());
  void run();
}

export function useOutbox() {
  return useSyncExternalStore(outbox.subscribe, outbox.all);
}
