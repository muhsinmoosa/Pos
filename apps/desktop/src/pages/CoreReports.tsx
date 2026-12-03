import type { ReportBucket, ReportRange, TaxAmount, TaxRow } from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { DateRange, defaultRange } from "../components/DateRange";
import { ErrorBanner } from "../components/Notices";
import { api, errorMessage } from "../lib/api";
import { downloadApiFile, saveBlob } from "../lib/download";
import { isoDate, money, pct, qty } from "../lib/format";
import { useSession } from "../lib/session";
import { methodName } from "./Customers";

/** Reports across modules and locations: sales summary, tax (with HSN/B2B), exports for the accountant. */
export function CoreReportsPage() {
  const { business, store, can } = useSession();
  const [range, setRange] = useState<ReportRange>(() => defaultRange(store?.id, can.admin, store?.timezone));
  const [tab, setTab] = useState<"sales" | "outlets" | "tax" | "export">("sales");
  // Head office compares every location; store managers see their own only.
  const tabs = can.admin ? (["sales", "outlets", "tax", "export"] as const) : (["sales", "tax", "export"] as const);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Reports</h1>
        <span className="muted">{business?.name}</span>
        <div className="spacer" />
        <nav className="seg">
          {tabs.map((t) => (
            <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {{ sales: "Sales", outlets: "By location", tax: "Tax", export: "Exports" }[t]}
            </button>
          ))}
        </nav>
      </div>
      <DateRange value={range} onChange={setRange} />
      {tab === "sales" && <SalesTab range={range} />}
      {tab === "outlets" && <OutletsTab range={range} />}
      {tab === "tax" && <TaxTab range={range} />}
      {tab === "export" && <ExportTab range={range} />}
    </div>
  );
}

function Card({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="card">
      <div className="card-label">{label}</div>
      <div className="card-value">{value}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}

function SalesTab({ range }: { range: ReportRange }) {
  const { business, currency } = useSession();
  const bid = business!.id;
  const r = useQuery({ queryKey: ["salesReport", bid, range], queryFn: () => api.salesReport(bid, range) });
  const m = (v: number) => money(v, currency);
  const d = r.data;
  if (r.error) return <ErrorBanner error={r.error} />;
  if (!d) return <p className="muted">Loading…</p>;
  const margin = d.cost > 0 ? d.taxable - d.cost : null;
  return (
    <>
      <div className="cards">
        <Card label="Net sales" value={m(d.net)} sub={`${d.invoices} bills · ${d.creditNotes} returns`} />
        <Card label="Gross" value={m(d.gross)} sub={`Returns ${m(d.returns)}`} />
        <Card label="Tax" value={m(d.tax)} sub={`Taxable ${m(d.taxable)}`} />
        <Card label="Average bill" value={m(d.averageBill)} />
        <Card label="Discounts" value={m(d.discount)} sub={`Charges ${m(d.charges)} · round-off ${m(d.roundOff)}`} />
        {margin != null && <Card label="Margin" value={m(margin)} sub={`${d.taxable ? Math.round((margin / d.taxable) * 100) : 0}% of taxable value`} />}
      </div>
      <section className="panel">
        <h2>Sales by day</h2>
        <DayChart days={d.byDay} currency={currency} />
      </section>
      <div className="grid2 top">
        <BucketTable title="By hour" rows={d.byHour.map((b) => ({ ...b, name: `${b.key}:00` }))} currency={currency} />
        <BucketTable title="By payment" rows={d.byPayment.map((b) => ({ ...b, name: methodName(b.key) }))} currency={currency} countLabel="Payments" />
        <BucketTable title="By location" rows={d.byStore} currency={currency} />
        <BucketTable title="By module" rows={d.byModule} currency={currency} />
        <BucketTable title="By channel" rows={d.byChannel} currency={currency} />
        <BucketTable title="By staff" rows={d.byStaff} currency={currency} />
        <BucketTable title="By category" rows={d.byCategory} currency={currency} showQty showCost />
        <BucketTable title="Top items" rows={d.topItems} currency={currency} showQty showCost />
      </div>
    </>
  );
}

/** Head office: every location side by side over the period (the store filter doesn't apply). */
function OutletsTab({ range }: { range: ReportRange }) {
  const { business, currency } = useSession();
  const bid = business!.id;
  const r = useQuery({
    queryKey: ["outletReport", bid, range.from, range.to],
    queryFn: () => api.outletReport(bid, { from: range.from, to: range.to }),
  });
  const m = (v: number) => money(v, currency);
  if (r.error) return <ErrorBanner error={r.error} />;
  if (!r.data) return <p className="muted">Loading…</p>;
  const rows = [...r.data.outlets, r.data.total];
  return (
    <section className="panel">
      <h2>Locations compared</h2>
      <p className="muted small">Every location of the business for these dates, busiest first. Margin is taxable value less known cost.</p>
      <table className="table">
        <thead>
          <tr>
            <th>Location</th>
            <th className="num">Bills</th>
            <th className="num">Gross</th>
            <th className="num">Returns</th>
            <th className="num">Net</th>
            <th className="num">Tax</th>
            <th className="num">Discounts</th>
            <th className="num">Average bill</th>
            <th className="num">Margin</th>
            <th>Share of net</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((o, i) => (
            <tr key={o.storeId || "total"} className={i === rows.length - 1 ? "strong" : ""}>
              <td>
                {o.name} {o.code && <span className="mono muted">{o.code}</span>}
              </td>
              <td className="num">
                {o.invoices}
                {o.creditNotes > 0 && <span className="muted small"> / {o.creditNotes} ret.</span>}
              </td>
              <td className="num">{m(o.gross)}</td>
              <td className="num">{m(o.returns)}</td>
              <td className="num strong">{m(o.net)}</td>
              <td className="num">{m(o.tax)}</td>
              <td className="num">{m(o.discount)}</td>
              <td className="num">{m(o.averageBill)}</td>
              <td className="num">{o.cost > 0 ? m(o.margin) : "—"}</td>
              <td>
                <div className="row" style={{ gap: 6 }}>
                  <div style={{ width: 80, height: 8, background: "var(--border)", borderRadius: 4 }}>
                    <div style={{ width: `${o.shareBps / 100}%`, height: 8, background: "var(--primary)", borderRadius: 4 }} />
                  </div>
                  <span className="small">{pct(o.shareBps)}</span>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** One bar per day (net sales); hover shows the figures; the table below the chart has the same numbers. */
function DayChart({ days, currency }: { days: ReportBucket[]; currency: string }) {
  if (days.length === 0) return <p className="muted">No sales in this period.</p>;
  const max = Math.max(1, ...days.map((d) => d.total));
  const w = 720;
  const h = 180;
  const gap = 2;
  const bw = Math.max(2, Math.min(40, (w - gap * days.length) / days.length));
  return (
    <svg viewBox={`0 0 ${w} ${h + 24}`} className="chart" role="img" aria-label="Net sales by day">
      <line x1={0} x2={w} y1={h} y2={h} stroke="var(--border)" />
      {days.map((d, i) => {
        const bh = Math.max(0, (d.total / max) * (h - 8));
        const x = i * (bw + gap);
        return (
          <g key={d.key} className="chart-bar">
            <rect x={x - gap / 2} y={0} width={bw + gap} height={h} fill="transparent" />
            <path d={`M${x},${h} v${-Math.max(0, bh - 4)} q0,-4 4,-4 h${bw - 8} q4,0 4,4 v${Math.max(0, bh - 4)} z`} fill="var(--primary)" />
            <title>{`${d.key}: ${money(d.total, currency)} (${d.count} bills)`}</title>
            {(days.length <= 14 || i % Math.ceil(days.length / 10) === 0) && (
              <text x={x + bw / 2} y={h + 16} textAnchor="middle" fontSize="11" fill="var(--muted)">
                {d.key.slice(5)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function BucketTable({
  title,
  rows,
  currency,
  showQty,
  showCost,
  countLabel = "Bills",
}: {
  title: string;
  rows: ReportBucket[];
  currency: string;
  showQty?: boolean;
  showCost?: boolean;
  countLabel?: string;
}) {
  const m = (v: number) => money(v, currency);
  const withCost = showCost && rows.some((r) => (r.cost ?? 0) > 0);
  return (
    <section className="panel">
      <h2>{title}</h2>
      <table className="table compact">
        <thead>
          <tr>
            <th />
            <th className="num">{showQty ? "Qty" : countLabel}</th>
            <th className="num">Total</th>
            {withCost && <th className="num">Margin</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((b) => (
            <tr key={b.key}>
              <td>{b.name || b.key}</td>
              <td className="num">{showQty ? qty((b.qtyMilli ?? 0) / 1000) : b.count}</td>
              <td className="num strong">{m(b.total)}</td>
              {withCost && <td className="num">{b.cost ? m(b.taxable - b.cost) : "—"}</td>}
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={4} className="empty">
                Nothing yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

const comps = (c: TaxAmount[], currency: string) => c.map((x) => `${x.name} ${pct(x.rateBps)}: ${money(x.amount, currency)}`).join(" · ");

function TaxTable({ title, rows, currency, keyLabel }: { title: string; rows: TaxRow[]; currency: string; keyLabel: string }) {
  const m = (v: number) => money(v, currency);
  return (
    <section className="panel">
      <h2>{title}</h2>
      <table className="table compact">
        <thead>
          <tr>
            <th>{keyLabel}</th>
            <th className="num">Taxable</th>
            <th className="num">Tax</th>
            <th>Components</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.key + i}>
              <td>
                {r.key} {r.unit && <span className="muted small">{r.unit}</span>}
                {r.qtyMilli ? <span className="muted small"> · {qty(r.qtyMilli / 1000)}</span> : null}
              </td>
              <td className="num">{m(r.taxable)}</td>
              <td className="num strong">{m(r.tax)}</td>
              <td className="small muted">{comps(r.components, currency)}</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={4} className="empty">
                Nothing in this period.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

function TaxTab({ range }: { range: ReportRange }) {
  const { business, currency } = useSession();
  const bid = business!.id;
  const r = useQuery({ queryKey: ["taxReport", bid, range], queryFn: () => api.taxReport(bid, range) });
  const m = (v: number) => money(v, currency);
  const d = r.data;
  if (r.error) return <ErrorBanner error={r.error} />;
  if (!d) return <p className="muted">Loading…</p>;
  return (
    <>
      <div className="cards">
        <Card label="Taxable value" value={m(d.taxable)} />
        <Card label="Tax" value={m(d.tax)} />
        <Card label="Credit notes" value={m(d.creditNotes)} />
        {d.byComponent.map((c) => (
          <Card key={c.name + c.rateBps} label={`${c.name} ${pct(c.rateBps)}`} value={m(c.amount)} />
        ))}
      </div>
      <div className="grid2 top">
        <TaxTable title="By rate" rows={d.byRate} currency={currency} keyLabel="Rate" />
        <TaxTable title="Tax code summary (HSN/SAC)" rows={d.byTaxCode} currency={currency} keyLabel="Code" />
        <TaxTable title="Sales to other regions (B2C)" rows={d.b2cInterRegion} currency={currency} keyLabel="Region · rate" />
        <section className="panel">
          <h2>Business customers (B2B)</h2>
          <table className="table compact">
            <thead>
              <tr>
                <th>No.</th>
                <th>Customer</th>
                <th>{business?.taxIdLabel || "Tax ID"}</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {d.b2b.map((x) => (
                <tr key={x.module + x.id}>
                  <td>
                    {x.no} {x.kind === "credit_note" && <span className="badge warn">Credit note</span>}
                  </td>
                  <td>{x.customerName}</td>
                  <td className="mono small">{x.customerTaxId}</td>
                  <td className="num">{m(x.total)}</td>
                </tr>
              ))}
              {d.b2b.length === 0 && (
                <tr>
                  <td colSpan={4} className="empty">
                    No B2B invoices.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      </div>
    </>
  );
}

function ExportTab({ range }: { range: ReportRange }) {
  const { business } = useSession();
  const bid = business!.id;
  const [month, setMonth] = useState(() => isoDate().slice(0, 7));
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const run = async (what: string, f: () => Promise<void>) => {
    setBusy(what);
    setErr("");
    try {
      await f();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy("");
    }
  };
  const gstr1 = () =>
    run("gstr1", async () => {
      const [y, mo] = month.split("-").map(Number);
      const last = new Date(y, mo, 0).getDate();
      const data = await api.gstr1(bid, { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}`, storeId: range.storeId });
      saveBlob(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }), `GSTR1_${String(mo).padStart(2, "0")}${y}.json`);
    });
  const files: [string, string, string, string][] = [
    ["csv", "Invoice lines (CSV)", "Every invoice and credit note line with tax, for spreadsheets.", api.documentsCsvPath(bid, range)],
    ["tally", "Tally (XML)", "Sales, credit notes and dues receipts as Tally vouchers (Gateway of Tally → Import Data → Vouchers).", api.tallyXmlPath(bid, range)],
    ["journal", "Journal (CSV)", "The same vouchers as debit/credit lines for Zoho Books, QuickBooks, Xero.", api.journalCsvPath(bid, range)],
  ];
  return (
    <div className="grid2 top">
      <section className="panel">
        <h2>For the period above</h2>
        {files.map(([key, label, help, path]) => (
          <div key={key} className="row between" style={{ marginBottom: 12 }}>
            <div>
              <div className="strong">{label}</div>
              <div className="muted small">{help}</div>
            </div>
            <button disabled={!!busy} onClick={() => run(key, () => downloadApiFile(path, `${key}.dat`))}>
              {busy === key ? "Preparing…" : "Download"}
            </button>
          </div>
        ))}
        <p className="muted small">Ledger names for Tally are in Settings → Accounting.</p>
      </section>
      {business?.country === "IN" && (
        <section className="panel">
          <h2>GSTR-1</h2>
          <p className="muted small">The GST portal's offline-tool JSON for one month (B2B, B2C large and small, credit notes, HSN summary).</p>
          <div className="row">
            <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
            <button className="primary" disabled={!!busy} onClick={() => void gstr1()}>
              {busy === "gstr1" ? "Preparing…" : "Download JSON"}
            </button>
          </div>
        </section>
      )}
      {err && <div className="banner error span2">{err}</div>}
    </div>
  );
}
