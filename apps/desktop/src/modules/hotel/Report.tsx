import type { PaymentMethod } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../lib/api";
import { shortDay } from "../../lib/format";
import { methodLabel } from "../../lib/receipt";
import { HotelError, NoProperty, bpsPct, useHotel } from "./common";

/** Night audit (post tonight's room charges) and the daily hotel report. */
export function HotelReportPage() {
  const { sid, store, today, m } = useHotel();
  const qc = useQueryClient();
  const [date, setDate] = useState(today);
  const r = useQuery({ queryKey: ["hotel", "daily", sid, date], queryFn: () => api.hotel.dailyReport(sid, date), enabled: !!sid });
  const audit = useMutation({
    mutationFn: () => api.hotel.nightAudit(sid, date),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["hotel"] }),
  });
  if (!store) return <NoProperty />;
  const d = r.data;
  const payTotal = d ? Object.values(d.payments ?? {}).reduce((a, b) => a + b, 0) : 0;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Night audit &amp; report</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        <input type="date" value={date} max={today} onChange={(e) => e.target.value && setDate(e.target.value)} />
        <button className="primary" onClick={() => audit.mutate()} disabled={audit.isPending}>
          {audit.isPending ? "Running…" : `Run night audit for ${shortDay(date)}`}
        </button>
      </div>
      <HotelError error={r.error ?? audit.error} />
      {audit.data && (
        <div className="banner">
          Night {shortDay(audit.data.night)}: {audit.data.posted} room charge{audit.data.posted === 1 ? "" : "s"} posted.
          {audit.data.pendingArrivals > 0 && ` ${audit.data.pendingArrivals} arrival(s) still to check in or mark as no-show.`}
        </div>
      )}
      {d && d.pendingAudits > 0 && (
        <div className="banner error" role="alert">
          {d.pendingAudits} in-house night{d.pendingAudits === 1 ? "" : "s"} not posted yet for this date — run the night
          audit so room revenue is complete.
        </div>
      )}
      {r.isLoading && <p className="muted">Loading…</p>}
      {d && (
        <>
          <div className="cards">
            <Card label="Occupancy" value={bpsPct(d.occupancyBps)} sub={`${d.occupied} of ${d.rooms} rooms`} tone="ok" />
            <Card label="ADR" value={m(d.adr)} sub="Average daily rate" />
            <Card label="RevPAR" value={m(d.revpar)} sub="Revenue per available room" />
            <Card label="Room revenue" value={m(d.roomRevenue)} />
            <Card label="Other charges" value={m(d.otherCharges)} />
            <Card label="Arrivals" value={String(d.arrivals)} sub={`${d.departures} departures`} />
            <Card label="No-shows" value={String(d.noShows)} tone={d.noShows ? "warn" : undefined} />
          </div>
          <section className="panel narrow">
            <h2>Payments by method</h2>
            <table className="table compact">
              <tbody>
                {(Object.keys(methodLabel) as PaymentMethod[]).map((k) => {
                  const v = d.payments?.[k] ?? 0;
                  return (
                    <tr key={k}>
                      <td>{methodLabel[k]}</td>
                      <td className="bar-cell">
                        <div className="bar" style={{ width: `${payTotal ? (v / payTotal) * 100 : 0}%` }} />
                      </td>
                      <td className="num strong">{m(v)}</td>
                    </tr>
                  );
                })}
                <tr>
                  <td className="strong">Total</td>
                  <td />
                  <td className="num strong">{m(payTotal)}</td>
                </tr>
              </tbody>
            </table>
          </section>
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
