import type { ShiftReport } from "@pos/api-client";
import { parseMoney } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../components/Modal";
import { ErrorBanner } from "../components/Notices";
import { api, errorMessage } from "../lib/api";
import { isApprovalCancelled, useApproval } from "../lib/approval";
import { dateTime, money } from "../lib/format";
import { printReceiptDoc } from "../lib/hardware/print";
import type { PrintDoc } from "../lib/hardware/escpos";
import { escapeHtml } from "../lib/receipt";
import { useSession } from "../lib/session";
import { methodName } from "./Customers";

/** The caller's shift at this till (open, X report, cash in/out, close with Z report) and past shifts. */
export function ShiftsPage() {
  const { store, currency, can } = useSession();
  const sid = store?.id ?? "";
  const qc = useQueryClient();
  const approve = useApproval();
  const cur = useQuery({ queryKey: ["shift", sid], queryFn: () => api.currentShift(sid), enabled: !!sid });
  const list = useQuery({ queryKey: ["shifts", sid], queryFn: () => api.shifts(sid, { limit: 50 }), enabled: !!sid });
  const [open, setOpen] = useState({ register: "Main", float: "" });
  const [cash, setCash] = useState({ kind: "pay_in" as "pay_in" | "pay_out", amount: "", note: "" });
  const [counted, setCounted] = useState("");
  const [shown, setShown] = useState<ShiftReport | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["shift", sid] });
    void qc.invalidateQueries({ queryKey: ["shifts", sid] });
  };
  const openM = useMutation({
    mutationFn: () => api.openShift(sid, { register: open.register, openingFloat: parseMoney(open.float || "0", currency) || 0 }),
    onSuccess: refresh,
  });
  const moveCash = async () => {
    setErr(null);
    const sh = cur.data!;
    try {
      const amount = parseMoney(cash.amount, currency);
      await approve(
        (pin) => api.moveCash(sid, sh.id, { kind: cash.kind, amount, note: cash.note, approvalPin: pin }),
        `Taking ${money(amount, currency)} out of the drawer`,
      );
      setCash({ ...cash, amount: "", note: "" });
      refresh();
    } catch (e) {
      if (!isApprovalCancelled(e)) setErr(e);
    }
  };
  const closeM = useMutation({
    mutationFn: () => api.closeShift(sid, cur.data!.id, { countedCash: parseMoney(counted || "0", currency) || 0 }),
    onSuccess: (z) => {
      setCounted("");
      setShown(z);
      refresh();
    },
  });
  if (!store) return <div className="empty">Choose a location.</div>;
  const sh = cur.data;
  const m = (v: number) => money(v, currency);

  return (
    <div className="page">
      <div className="page-head">
        <h1>Shift</h1>
        <span className="muted">{store.name}</span>
        {store.requireShift && <span className="badge">Shifts required here</span>}
      </div>
      <ErrorBanner error={cur.error} />
      {cur.isSuccess && !sh && (
        <form className="panel narrow" onSubmit={(e) => (e.preventDefault(), openM.mutate())}>
          <h2>Open a shift</h2>
          <label className="field">
            <span>Register</span>
            <input value={open.register} onChange={(e) => setOpen({ ...open, register: e.target.value })} />
          </label>
          <label className="field">
            <span>Cash in the drawer (float)</span>
            <input value={open.float} inputMode="decimal" placeholder="0.00" onChange={(e) => setOpen({ ...open, float: e.target.value })} autoFocus />
          </label>
          <button className="primary" disabled={openM.isPending}>
            Open shift
          </button>
          <ErrorBanner error={openM.error} />
        </form>
      )}
      {sh && (
        <div className="grid2 top">
          <section className="panel">
            <div className="row between">
              <h2>X report · {sh.register}</h2>
              <button onClick={() => void printShift(sh, store.name, currency).catch((e) => setErr(e))}>Print X</button>
            </div>
            <ShiftFigures r={sh} currency={currency} />
          </section>
          <section className="panel">
            <h2>Cash in / out</h2>
            <form className="form" onSubmit={(e) => (e.preventDefault(), void moveCash())}>
              <div className="seg">
                <button type="button" className={cash.kind === "pay_in" ? "active" : ""} onClick={() => setCash({ ...cash, kind: "pay_in" })}>
                  Pay in
                </button>
                <button type="button" className={cash.kind === "pay_out" ? "active" : ""} onClick={() => setCash({ ...cash, kind: "pay_out" })}>
                  Pay out
                </button>
              </div>
              <label className="field">
                <span>Amount</span>
                <input inputMode="decimal" value={cash.amount} onChange={(e) => setCash({ ...cash, amount: e.target.value })} />
              </label>
              <label className="field">
                <span>What for</span>
                <input value={cash.note} onChange={(e) => setCash({ ...cash, note: e.target.value })} placeholder={cash.kind === "pay_in" ? "Change from the bank" : "Milk, courier…"} />
              </label>
              <button disabled={!(parseMoney(cash.amount, currency) > 0) || !cash.note.trim()}>{cash.kind === "pay_in" ? "Add cash" : "Take cash out"}</button>
              {cash.kind === "pay_out" && !can.manager && <p className="muted small">A manager approves pay-outs with their PIN.</p>}
            </form>
            <ErrorBanner error={err} />
            <h2>Close the shift</h2>
            <form className="row" onSubmit={(e) => (e.preventDefault(), closeM.mutate())}>
              <input inputMode="decimal" placeholder={`Counted cash (expected ${m(sh.cashExpected)})`} value={counted} onChange={(e) => setCounted(e.target.value)} />
              <button className="danger" disabled={counted === "" || closeM.isPending} onClick={(e) => !confirm("Close this shift?") && e.preventDefault()}>
                Close shift
              </button>
            </form>
            <ErrorBanner error={closeM.error} />
          </section>
        </div>
      )}
      <h2>{can.manager ? "All shifts here" : "Your shifts"}</h2>
      <table className="table">
        <thead>
          <tr>
            <th>Opened</th>
            <th>By</th>
            <th>Register</th>
            <th>Closed</th>
            <th className="num">Expected</th>
            <th className="num">Counted</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((s) => (
            <tr key={s.id} className="clickable" onClick={() => void api.shiftReport(sid, s.id).then(setShown, setErr)}>
              <td>{dateTime(s.openedAt, store.timezone)}</td>
              <td>{s.openedByName}</td>
              <td>{s.register}</td>
              <td>{s.closedAt ? dateTime(s.closedAt, store.timezone) : <span className="badge ok">Open</span>}</td>
              <td className="num">{s.expectedCash != null ? m(s.expectedCash) : "—"}</td>
              <td className={`num ${s.countedCash != null && s.expectedCash != null && s.countedCash !== s.expectedCash ? "warn-text" : ""}`}>
                {s.countedCash != null ? m(s.countedCash) : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {shown && (
        <Modal
          title={`${shown.closedAt ? "Z" : "X"} report · ${shown.openedByName}`}
          onClose={() => setShown(null)}
          footer={<button onClick={() => void printShift(shown, store.name, currency).catch((e) => alert(errorMessage(e)))}>Print</button>}
        >
          <ShiftFigures r={shown} currency={currency} />
        </Modal>
      )}
    </div>
  );
}

function rows(r: ShiftReport): [string, number][] {
  return [
    ["Opening float", r.openingFloat],
    ["Sales", r.sales],
    ["Refunds", r.refunds],
    ["Dues collected", r.dues],
    ["Vouchers sold", r.vouchers ?? 0],
    ["Pay-ins", r.payIns],
    ["Pay-outs", r.payOuts],
  ];
}

export function ShiftFigures({ r, currency }: { r: ShiftReport; currency: string }) {
  const m = (v: number) => money(v, currency);
  return (
    <>
      <table className="table compact">
        <tbody>
          {rows(r).map(([k, v]) => (
            <tr key={k}>
              <td>{k}</td>
              <td className="num">{m(v)}</td>
            </tr>
          ))}
          {r.byMethod.map((b) => (
            <tr key={b.method}>
              <td className="muted">
                {methodName(b.method)} ({b.count})
              </td>
              <td className="num muted">{m(b.amount)}</td>
            </tr>
          ))}
          <tr>
            <td className="strong">Cash expected</td>
            <td className="num strong">{m(r.cashExpected)}</td>
          </tr>
          {r.countedCash != null && (
            <tr>
              <td className="strong">Counted</td>
              <td className="num strong">{m(r.countedCash)}</td>
            </tr>
          )}
          {r.difference != null && (
            <tr>
              <td className={r.difference ? "warn-text strong" : "ok-text"}>{r.difference < 0 ? "Short" : r.difference > 0 ? "Over" : "Balanced"}</td>
              <td className="num strong">{m(r.difference)}</td>
            </tr>
          )}
        </tbody>
      </table>
      {r.movements.length > 0 && (
        <ul className="small muted">
          {r.movements.map((mv, i) => (
            <li key={i}>
              {mv.kind === "pay_in" ? "In" : "Out"} {m(Math.abs(mv.amount))}: {mv.note}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Prints the X or Z report on the receipt printer. */
export function printShift(r: ShiftReport, storeName: string, currency: string) {
  const m = (v: number) => money(v, currency);
  const doc: PrintDoc = {
    title: [`${r.closedAt ? "Z" : "X"} report`],
    header: [storeName, r.register],
    meta: [
      ["Cashier", r.openedByName],
      ["Opened", dateTime(r.openedAt)],
      ...(r.closedAt ? ([["Closed", dateTime(r.closedAt)]] as [string, string][]) : []),
    ],
    lines: [...rows(r).map(([k, v]) => ({ name: k, amount: m(v) })), ...r.byMethod.map((b) => ({ name: `${methodName(b.method)} (${b.count})`, amount: m(b.amount) }))],
    totals: [
      { label: "Cash expected", value: m(r.cashExpected), bold: true },
      ...(r.countedCash != null ? [{ label: "Counted", value: m(r.countedCash) }] : []),
      ...(r.difference != null ? [{ label: "Difference", value: m(r.difference), bold: true }] : []),
    ],
  };
  const html = () =>
    `<!doctype html><html><head><meta charset="utf-8"><style>@page{size:80mm auto;margin:0}body{width:72mm;margin:0 auto;font:12px "Courier New",monospace}td.r{text-align:right}table{width:100%}</style></head><body>
<h3 style="text-align:center">${escapeHtml(doc.title[0])}</h3><div style="text-align:center">${escapeHtml(storeName)} · ${escapeHtml(r.register)}</div>
<table>${doc.meta!.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td class="r">${escapeHtml(v)}</td></tr>`).join("")}</table><hr>
<table>${doc.lines.map((l) => `<tr><td>${escapeHtml(l.name)}</td><td class="r">${escapeHtml(l.amount ?? "")}</td></tr>`).join("")}</table><hr>
<table>${doc.totals!.map((t) => `<tr><td><b>${escapeHtml(t.label)}</b></td><td class="r"><b>${escapeHtml(t.value)}</b></td></tr>`).join("")}</table></body></html>`;
  return printReceiptDoc(doc, html);
}
