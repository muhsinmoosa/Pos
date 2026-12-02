import type { Ingredient, SalesChannel, TaxRate, WasteReason } from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";

// Small form pieces shared by the menu, settings, stock and purchasing screens.

export const CHANNELS: { id: SalesChannel; label: string }[] = [
  { id: "dine_in", label: "Dine-in" },
  { id: "takeaway", label: "Takeaway" },
  { id: "delivery", label: "Delivery" },
  { id: "online", label: "Online" },
];

/** "Dine-in, Takeaway"; "All" for an empty list. */
export const channelsText = (list: SalesChannel[]) =>
  list.length ? CHANNELS.filter((c) => list.includes(c.id)).map((c) => c.label).join(", ") : "All";

/** Channel checkboxes; none ticked = sold on every channel. */
export function ChannelChecks({ value, onChange }: { value: SalesChannel[]; onChange: (v: SalesChannel[]) => void }) {
  return (
    <div className="field">
      <span>Sold on (none ticked = every channel)</span>
      <div className="row">
        {CHANNELS.map((c) => (
          <label key={c.id} className="check">
            <input
              type="checkbox"
              checked={value.includes(c.id)}
              onChange={(e) => onChange(e.target.checked ? [...value, c.id] : value.filter((x) => x !== c.id))}
            />
            {c.label}
          </label>
        ))}
      </div>
    </div>
  );
}

/** Serving hours "HH:MM"; both empty = all day. An end before the start runs past midnight. */
export function HoursFields({ from, to, onChange }: { from: string; to: string; onChange: (from: string, to: string) => void }) {
  return (
    <div className="field">
      <span>Serving hours (empty = all day)</span>
      <div className="row">
        <input type="time" value={from} onChange={(e) => onChange(e.target.value, to)} aria-label="Served from" />
        <span className="muted">to</span>
        <input type="time" value={to} onChange={(e) => onChange(from, e.target.value)} aria-label="Served until" />
        {(from || to) && (
          <button type="button" className="small" onClick={() => onChange("", "")}>
            All day
          </button>
        )}
      </div>
    </div>
  );
}

/** Both set, or both empty. */
export const hoursOk = (from: string, to: string) => !!from === !!to;

/** The business's core tax rates (Settings → Taxes). */
export function useTaxRates(bid: string) {
  return useQuery({ queryKey: ["tax-rates", bid], queryFn: () => api.taxRates(bid), enabled: !!bid, staleTime: 60_000 });
}

/** Total rate of a core tax rate inside the seller's region (e.g. 2.5% + 2.5% = 500). */
export const rateBps = (r: TaxRate) => r.components.reduce((s, c) => s + c.rateBps, 0);

/** A core tax rate select: non-archived rates plus the current one (even if archived). */
export function TaxRateSelect({
  rates,
  value,
  onChange,
  none,
}: {
  rates: TaxRate[];
  value: string;
  onChange: (id: string) => void;
  /** Label of the "" option. */
  none: string;
}) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{none}</option>
      {rates
        .filter((r) => !r.archived || r.id === value)
        .map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
    </select>
  );
}

/** Ingredient select; `taken` ids are disabled (each ingredient once). */
export function IngredientSelect({
  ingredients,
  value,
  onChange,
  taken = [],
}: {
  ingredients: Ingredient[];
  value: string;
  onChange: (id: string) => void;
  taken?: string[];
}) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Ingredient">
      <option value="">— choose —</option>
      {ingredients.map((g) => (
        <option key={g.id} value={g.id} disabled={g.id !== value && taken.includes(g.id)}>
          {g.name}
        </option>
      ))}
    </select>
  );
}

/** Positive quantity (up to 3 decimals) from text, else NaN. */
export function posQty(text: string): number {
  const n = Math.round(Number(text) * 1000) / 1000;
  return text.trim() && Number.isFinite(n) && n > 0 ? n : NaN;
}

export const WASTE_REASONS: { id: WasteReason; label: string }[] = [
  { id: "spoiled", label: "Spoiled" },
  { id: "expired", label: "Expired" },
  { id: "overcooked", label: "Overcooked / burnt" },
  { id: "dropped", label: "Dropped / spilt" },
  { id: "returned", label: "Returned by guest" },
  { id: "staff_meal", label: "Staff meal" },
  { id: "other", label: "Other" },
];
export const wasteLabel = (r: string) => WASTE_REASONS.find((x) => x.id === r)?.label ?? r;
