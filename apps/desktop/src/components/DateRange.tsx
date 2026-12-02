import type { ReportRange } from "@pos/api-client";
import { isoDate } from "../lib/format";
import { useSession } from "../lib/session";

/** A period for reports: preset buttons plus from/to dates, and the location (this one or all, for admins). */
export function DateRange({ value, onChange, allStores = true }: { value: ReportRange; onChange: (r: ReportRange) => void; allStores?: boolean }) {
  const { store, stores, business, can } = useSession();
  const tz = store?.timezone;
  const today = isoDate(new Date(), tz);
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return isoDate(d, tz);
  };
  const monthStart = (back: number) => {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - back);
    return isoDate(d, tz);
  };
  const monthEnd = (back: number) => {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - back + 1);
    d.setDate(0);
    return isoDate(d, tz);
  };
  const presets: [string, string, string][] = [
    ["Today", today, today],
    ["Yesterday", day(-1), day(-1)],
    ["7 days", day(-6), today],
    ["30 days", day(-29), today],
    ["This month", monthStart(0), today],
    ["Last month", monthStart(1), monthEnd(1)],
  ];
  const mine = stores.filter((s) => s.businessId === business?.id);
  return (
    <div className="filters">
      <div className="seg">
        {presets.map(([label, from, to]) => (
          <button key={label} className={value.from === from && value.to === to ? "active" : ""} onClick={() => onChange({ ...value, from, to })}>
            {label}
          </button>
        ))}
      </div>
      <input type="date" aria-label="From" value={value.from ?? today} max={value.to} onChange={(e) => onChange({ ...value, from: e.target.value })} />
      <span className="muted">to</span>
      <input type="date" aria-label="To" value={value.to ?? today} min={value.from} onChange={(e) => onChange({ ...value, to: e.target.value })} />
      <select aria-label="Location" value={value.storeId ?? ""} onChange={(e) => onChange({ ...value, storeId: e.target.value || undefined })}>
        {allStores && can.admin && <option value="">All locations</option>}
        {mine
          .filter((s) => can.admin || s.id === store?.id)
          .map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
      </select>
    </div>
  );
}

/** Today at the current store (or all stores for admins). */
export function defaultRange(storeId: string | undefined, admin: boolean, tz?: string): ReportRange {
  const today = isoDate(new Date(), tz);
  return { from: today, to: today, storeId: admin ? undefined : storeId };
}
