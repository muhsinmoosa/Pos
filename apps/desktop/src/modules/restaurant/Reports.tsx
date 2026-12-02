import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime, pct, qty } from "../../lib/format";
import { NoOutlet, payLabel, platformName, typeLabel, useOutlet } from "./common";
import { wasteLabel } from "./menuForm";

const channelName = (c: string) => (c in typeLabel ? typeLabel[c as keyof typeof typeLabel] : platformName(c));

/** Daily report, or wastage over a date range. */
export function RestaurantReportsPage() {
  const { store } = useOutlet();
  const [tab, setTab] = useState<"daily" | "wastage">("daily");
  if (!store) return <NoOutlet />;
  const tabs = (
    <div className="seg">
      <button className={tab === "daily" ? "active" : ""} onClick={() => setTab("daily")}>
        Daily
      </button>
      <button className={tab === "wastage" ? "active" : ""} onClick={() => setTab("wastage")}>
        Wastage
      </button>
    </div>
  );
  return tab === "daily" ? <DailyReport tabs={tabs} /> : <WastageReportView tabs={tabs} />;
}

/** The outlet's day (in its time zone): sales, covers, channels, payments, best sellers, food cost. */
function DailyReport({ tabs }: { tabs: ReactNode }) {
  const { sid, store, m, today } = useOutlet();
  const [date, setDate] = useState(today);
  const r = useQuery({ queryKey: ["restaurant", "daily", sid, date], queryFn: () => api.restaurant.dailyReport(sid, date), enabled: !!sid });
  if (!store) return <NoOutlet />;
  const d = r.data;
  const payTotal = d ? Object.values(d.payments ?? {}).reduce((a, b) => a + b, 0) : 0;
  const chanTotal = d ? d.byChannel.reduce((a, c) => a + c.total, 0) : 0;
  const net = d ? d.total - d.tax : 0;
  const foodPct = d && net > 0 ? Math.round((d.foodCost / net) * 10000) : null;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Daily report</h1>
        <span className="muted">{store.name}</span>
        {tabs}
        <div className="spacer" />
        <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Day" />
        {date !== today && <button onClick={() => setDate(today)}>Today</button>}
      </div>
      <ErrorBanner error={r.error} />
      {r.isLoading && <p className="muted">Loading…</p>}
      {d && (
        <>
          <div className="cards" data-testid="report-cards">
            <Card label="Sales" value={m(d.total)} sub={`${d.orders} paid order${d.orders === 1 ? "" : "s"}`} tone="ok" />
            <Card label="Covers" value={String(d.covers)} sub={d.covers ? `${m(Math.round(d.total / d.covers))} per cover` : undefined} />
            <Card label="Average bill" value={m(d.averageBill)} />
            <Card label="Discounts" value={m(d.discount)} sub={`Subtotal ${m(d.subtotal)}`} />
            <Card label="Tax" value={m(d.tax)} />
            <Card label="Cancelled" value={String(d.cancelled)} tone={d.cancelled ? "warn" : undefined} />
            <Card label="Running now" value={String(d.running)} sub="open or billed" />
            <Card
              label="Food cost"
              value={m(d.foodCost)}
              sub={foodPct != null ? `${pct(foodPct)} of sales before tax` : undefined}
              tone={foodPct != null && foodPct > 3500 ? "warn" : undefined}
            />
          </div>
          <div className="grid2 top">
            <section className="panel">
              <h2>By channel</h2>
              <table className="table compact">
                <tbody>
                  {d.byChannel.map((c) => (
                    <tr key={c.channel}>
                      <td>{channelName(c.channel)}</td>
                      <td className="num muted">{c.orders}</td>
                      <td className="bar-cell">
                        <div className="bar" style={{ width: `${chanTotal ? (c.total / chanTotal) * 100 : 0}%` }} />
                      </td>
                      <td className="num strong">{m(c.total)}</td>
                    </tr>
                  ))}
                  {d.byChannel.length === 0 && (
                    <tr>
                      <td className="muted">No sales.</td>
                    </tr>
                  )}
                </tbody>
              </table>
              <h2 style={{ marginTop: 16 }}>Payments</h2>
              <table className="table compact">
                <tbody>
                  {(Object.keys(payLabel) as (keyof typeof payLabel)[]).map((k) => {
                    const v = d.payments?.[k] ?? 0;
                    return (
                      <tr key={k}>
                        <td>{payLabel[k]}</td>
                        <td className="bar-cell">
                          <div className="bar" style={{ width: `${payTotal ? (v / payTotal) * 100 : 0}%` }} />
                        </td>
                        <td className="num strong">{m(v)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
            <section className="panel">
              <h2>Top dishes</h2>
              <table className="table compact">
                <thead>
                  <tr>
                    <th>Dish</th>
                    <th className="num">Qty</th>
                    <th className="num">Sales</th>
                  </tr>
                </thead>
                <tbody>
                  {d.topItems.map((t, i) => (
                    <tr key={t.itemId ?? `x${i}`}>
                      <td>{t.name}</td>
                      <td className="num">{qty(t.quantity)}</td>
                      <td className="num strong">{m(t.amount)}</td>
                    </tr>
                  ))}
                  {d.topItems.length === 0 && (
                    <tr>
                      <td colSpan={3} className="muted">
                        No sales on this day.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </section>
          </div>
          <section className="panel" style={{ marginTop: 16 }}>
            <div className="section-head">
              <h2>Ingredients used</h2>
              <span className="muted small">by kitchen tickets that day (net of cancelled ones), at today's cost</span>
              <div className="spacer" />
              <strong>{m(d.foodCost)}</strong>
            </div>
            <table className="table compact">
              <thead>
                <tr>
                  <th>Ingredient</th>
                  <th className="num">Used</th>
                  <th className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {d.consumption.map((c) => (
                  <tr key={c.ingredientId}>
                    <td>{c.name}</td>
                    <td className="num">{qty(c.quantity, c.unit)}</td>
                    <td className="num">{m(c.cost)}</td>
                  </tr>
                ))}
                {d.consumption.length === 0 && (
                  <tr>
                    <td colSpan={3} className="muted">
                      Nothing used (or no recipes yet).
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  );
}

/** Wastage between two days (outlet time zone): total cost, by reason, by item, every entry. */
function WastageReportView({ tabs }: { tabs: ReactNode }) {
  const { sid, store, m, today, tz } = useOutlet();
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const r = useQuery({
    queryKey: ["restaurant", "wastage", sid, from, to],
    queryFn: () => api.restaurant.wastageReport(sid, { from, to }),
    enabled: !!sid && from <= to,
  });
  const d = r.data;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Wastage</h1>
        <span className="muted">{store?.name}</span>
        {tabs}
        <div className="spacer" />
        <input type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} aria-label="From" />
        <span className="muted">to</span>
        <input type="date" value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} aria-label="To" />
      </div>
      <ErrorBanner error={r.error} />
      {r.isLoading && <p className="muted">Loading…</p>}
      {d && (
        <>
          <div className="cards">
            <Card label="Wastage cost" value={m(d.cost)} sub={`${d.entries.length} entr${d.entries.length === 1 ? "y" : "ies"}`} tone={d.cost ? "warn" : undefined} />
          </div>
          <div className="grid2 top">
            <section className="panel">
              <h2>By reason</h2>
              <Breakdown rows={d.byReason} total={d.cost} label={wasteLabel} />
            </section>
            <section className="panel">
              <h2>By item</h2>
              <Breakdown rows={d.byItem} total={d.cost} label={(k) => k} />
            </section>
          </div>
          <section className="panel" style={{ marginTop: 16 }}>
            <h2>Entries</h2>
            <table className="table compact">
              <thead>
                <tr>
                  <th>When</th>
                  <th>What</th>
                  <th>Reason</th>
                  <th className="num">Qty</th>
                  <th>Note</th>
                  <th className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {d.entries.map((w) => (
                  <tr key={w.id}>
                    <td>{dateTime(w.createdAt, tz)}</td>
                    <td>
                      {w.name}
                      {w.itemId && <span className="badge small">dish</span>}
                    </td>
                    <td>{wasteLabel(w.reason)}</td>
                    <td className="num">{qty(w.quantity)}</td>
                    <td className="muted">{w.note}</td>
                    <td className="num">{m(w.cost)}</td>
                  </tr>
                ))}
                {d.entries.length === 0 && (
                  <tr>
                    <td colSpan={6} className="muted">
                      No wastage in this period.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  );
}

function Breakdown({ rows, total, label }: { rows: { key: string; count: number; cost: number }[]; total: number; label: (k: string) => string }) {
  const { m } = useOutlet();
  return (
    <table className="table compact">
      <tbody>
        {rows.map((x) => (
          <tr key={x.key}>
            <td>{label(x.key)}</td>
            <td className="num muted">{x.count}</td>
            <td className="bar-cell">
              <div className="bar" style={{ width: `${total ? (x.cost / total) * 100 : 0}%` }} />
            </td>
            <td className="num strong">{m(x.cost)}</td>
          </tr>
        ))}
        {rows.length === 0 && (
          <tr>
            <td className="muted">None.</td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

function Card({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "ok" | "warn" }) {
  return (
    <div className={`card ${tone ?? ""}`}>
      <div className="card-label">{label}</div>
      <div className="card-value">{value}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}
