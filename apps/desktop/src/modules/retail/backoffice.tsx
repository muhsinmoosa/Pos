import type { Product, StockMovement, Unit } from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { isFractionalUnit, roundQty } from "../../lib/format";

/** Shared bits of the retail back office (inventory, counts, transfers, purchasing, promotions). */

export const MOVEMENT_LABEL: Record<StockMovement["reason"], string> = {
  receive: "Received",
  count: "Count",
  damage: "Damage / loss",
  expired: "Expired",
  return: "Return",
  correction: "Correction",
  sale: "Sale",
  refund: "Refund",
  purchase: "Purchase",
  purchase_return: "Purchase return",
  transfer_out: "Transfer out",
  transfer_in: "Transfer in",
};

/** A typed quantity: up to 3 decimals for weighed/measured units, whole numbers otherwise; NaN when invalid. */
export function parseQty(text: string, unit: Unit = "each"): number {
  if (!text.trim()) return NaN;
  const n = roundQty(Number(text));
  if (!Number.isFinite(n)) return NaN;
  return isFractionalUnit(unit) || Number.isInteger(n) ? n : NaN;
}

/** Basis points ↔ a percent typed by people ("12.5"). */
export const bpsToInput = (bps: number) => String(bps / 100);
export function parsePercent(text: string): number {
  const n = Number(text);
  return text.trim() && Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 100) : NaN;
}

/** The business's suppliers (archived ones left out). */
export function useSuppliers(bid: string) {
  return useQuery({
    queryKey: ["suppliers", bid, "all"],
    queryFn: async () => (await api.suppliers(bid, { limit: 500 })).items.filter((s) => !s.archived),
    enabled: !!bid,
    staleTime: 60_000,
  });
}

/** The business's tax rates (archived ones left out). */
export function useTaxRates(bid: string) {
  return useQuery({
    queryKey: ["taxRates", bid],
    queryFn: async () => (await api.taxRates(bid)).filter((r) => !r.archived),
    enabled: !!bid,
    staleTime: 60_000,
  });
}

/**
 * Search the business's products by name, SKU or barcode and pick one. Enter picks the first match, so a scanner
 * works too. Parents of variants are left out: stock and prices belong to the variants.
 */
export function ProductSearch({
  bid,
  onPick,
  placeholder = "Add product: search or scan",
  autoFocus,
}: {
  bid: string;
  onPick: (p: Product) => void;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const res = useQuery({
    queryKey: ["products", bid, "search", search],
    queryFn: () => api.retail.products(bid, { q: search, active: true, limit: 10 }),
    enabled: !!bid && !!search,
  });
  const items = (search ? res.data?.items ?? [] : []).filter((p) => !p.hasVariants);
  const pick = (p: Product) => {
    onPick(p);
    setQ("");
    setSearch("");
    setPending(false);
  };
  // Enter before the results arrived (a scanner is faster than the debounce): pick the first match once they do.
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!pending || res.isFetching || !res.data) return;
    if (items[0]) pick(items[0]);
    else setPending(false);
  });
  return (
    <div>
      <input
        value={q}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (items[0] && search === q.trim() && !res.isFetching) pick(items[0]);
            else if (q.trim()) (setSearch(q.trim()), setPending(true));
          }
        }}
      />
      {items.length > 0 && (
        <ul className="pick-list">
          {items.map((p) => (
            <li key={p.id}>
              <button type="button" className="pick-row" onClick={() => pick(p)}>
                <span>
                  <strong>{p.name}</strong> <span className="muted small">{p.sku || p.barcode}</span>
                </span>
                <span className="muted small">{p.unit}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {search && res.data && items.length === 0 && <p className="muted small">No products match.</p>}
    </div>
  );
}

/** "3 days left", "expired 2 days ago". */
export function daysLeftText(days: number | null): string {
  if (days == null) return "";
  if (days < 0) return `expired ${-days} day${days === -1 ? "" : "s"} ago`;
  if (days === 0) return "expires today";
  return `${days} day${days === 1 ? "" : "s"} left`;
}

/** Status of a document ("in_transit") as words. */
export const statusText = (s: string) => s.replace(/_/g, " ");
