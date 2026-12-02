import type { RetailPaymentMethod } from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { isoDate, money, qty } from "../../lib/format";
import { methodLabel } from "../../lib/receipt";
import { useSession } from "../../lib/session";

export function ReportsPage() {
  const { store, currency } = useSession();
  const sid = store?.id ?? "";
  const [date, setDate] = useState(isoDate(new Date(), store?.timezone));
  const r = useQuery({ queryKey: ["daily", sid, date], queryFn: () => api.retail.dailyReport(sid, date), enabled: !!sid });
  const m = (v: number) => money(v, currency);
  if (!store) return <div className="empty">Select a store.</div>;
  const d = r.data;
  const methodTotal = d ? Object.values(d.byMethod).reduce((a, b) => a + (b ?? 0), 0) : 0;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Daily report</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      </div>
      <ErrorBanner error={r.error} />
      {r.isLoading && <p className="muted">Loading…</p>}
      {d && (
        <>
          <div className="cards">
            <Card label="Total sales" value={m(d.total)} sub={`${d.salesCount} sale${d.salesCount === 1 ? "" : "s"}`} />
            <Card label="Tax" value={m(d.tax)} />
            <Card label="Refunds" value={m(d.refunds)} tone={d.refunds ? "warn" : undefined} />
            <Card label="Net" value={m(d.net)} tone="ok" />
            <Card label="Sales count" value={String(d.salesCount)} sub={`${qty(d.itemsSold)} items sold`} />
            <Card label="Discounts" value={m(d.discount)} sub={`Subtotal ${m(d.subtotal)}`} />
          </div>
          <div className="grid2 top">
            <section className="panel">
              <h2>By payment method</h2>
              <table className="table compact">
                <tbody>
                  {/* "Exchange" is returned goods paying for a new sale: shown only on days it happened. */}
                  {(Object.keys(methodLabel) as RetailPaymentMethod[]).filter((k) => k !== "exchange" || d.byMethod[k]).map((k) => {
                    const v = d.byMethod[k] ?? 0;
                    return (
                      <tr key={k}>
                        <td>{methodLabel[k]}</td>
                        <td className="bar-cell">
                          <div className="bar" style={{ width: `${methodTotal ? (v / methodTotal) * 100 : 0}%` }} />
                        </td>
                        <td className="num strong">{m(v)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
            <section className="panel">
              <h2>Top products</h2>
              <table className="table compact">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th className="num">Qty</th>
                    <th className="num">Sales</th>
                  </tr>
                </thead>
                <tbody>
                  {d.topProducts.map((p) => (
                    <tr key={p.productId}>
                      <td>{p.name}</td>
                      <td className="num">{qty(p.quantity)}</td>
                      <td className="num strong">{m(p.total)}</td>
                    </tr>
                  ))}
                  {d.topProducts.length === 0 && (
                    <tr>
                      <td colSpan={3} className="empty">
                        No sales on this day.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </section>
          </div>
        </>
      )}
    </div>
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
