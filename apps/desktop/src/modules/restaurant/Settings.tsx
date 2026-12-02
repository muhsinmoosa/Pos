import { qrSvg, type RestaurantSettings, type Table } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ErrorBanner } from "../../components/Notices";
import { QrCode } from "../../components/QrCode";
import { API_URL, api } from "../../lib/api";
import { escapeHtml as esc, printHtml } from "../../lib/receipt";
import { NoOutlet, pctToBps, typeLabel, useOutlet } from "./common";
import { TaxRateSelect, useTaxRates } from "./menuForm";

const SC_TYPES = ["dine_in", "takeaway", "delivery"] as const;

/** The page guests open from a table's QR code (served by the API). */
export const guestUrl = (token: string) => `${API_URL}/public/restaurant/qr/${encodeURIComponent(token)}`;

/** Managers: the outlet's billing rules (service charge, discount approval, QR ordering) and the tables' QR codes. */
export function RestaurantSettingsPage() {
  const { store } = useOutlet();
  if (!store) return <NoOutlet />;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Outlet settings</h1>
        <span className="muted">{store.name}</span>
      </div>
      <BillingRules />
      <TableQRCodes />
    </div>
  );
}

function BillingRules() {
  const { sid, bid } = useOutlet();
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["restaurant", "settings", sid], queryFn: () => api.restaurant.settings(sid) });
  const rates = useTaxRates(bid);
  const [sc, setSc] = useState("");
  const [types, setTypes] = useState<RestaurantSettings["serviceChargeTypes"]>([]);
  const [rateId, setRateId] = useState("");
  const [taxCode, setTaxCode] = useState("");
  const [approval, setApproval] = useState("");
  const [qr, setQr] = useState(false);
  const [central, setCentral] = useState(false);
  const [saved, setSaved] = useState(false);
  // Fill the form once the saved rules arrive (and again after saving).
  useEffect(() => {
    const s = settings.data;
    if (!s) return;
    setSc(String(s.serviceChargeBps / 100));
    setTypes(s.serviceChargeTypes);
    setRateId(s.serviceChargeTaxRateId);
    setTaxCode(s.serviceChargeTaxCode);
    setApproval(String(s.discountApprovalBps / 100));
    setQr(s.qrOrdering);
    setCentral(s.centralKitchen);
  }, [settings.data]);
  const scBps = pctToBps(sc || "0");
  const apBps = pctToBps(approval || "0");
  const valid = Number.isFinite(scBps) && scBps <= 5000 && Number.isFinite(apBps);
  const save = useMutation({
    mutationFn: () =>
      api.restaurant.saveSettings(sid, {
        serviceChargeBps: scBps,
        serviceChargeTypes: types,
        serviceChargeTaxRateId: rateId,
        serviceChargeTaxCode: taxCode.trim(),
        discountApprovalBps: apBps,
        qrOrdering: qr,
        centralKitchen: central,
      }),
    onSuccess: (s) => {
      qc.setQueryData(["restaurant", "settings", sid], s);
      setSaved(true);
    },
  });
  const touch = () => setSaved(false);
  return (
    <section className="panel narrow">
      <h2>Billing rules</h2>
      <ErrorBanner error={settings.error ?? rates.error ?? save.error} />
      {settings.data && (
        <form
          className="form-grid"
          onChange={touch}
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) save.mutate();
          }}
        >
          <label className="field">
            <span>Service charge % (0 = none)</span>
            <input value={sc} onChange={(e) => setSc(e.target.value)} inputMode="decimal" className={Number.isFinite(scBps) && scBps <= 5000 ? "" : "invalid"} />
          </label>
          <div className="field">
            <span>On orders of type</span>
            <div className="row">
              {SC_TYPES.map((t) => (
                <label key={t} className="check">
                  <input type="checkbox" checked={types.includes(t)} onChange={(e) => setTypes((cur) => (e.target.checked ? [...cur, t] : cur.filter((x) => x !== t)))} />
                  {typeLabel[t]}
                </label>
              ))}
            </div>
          </div>
          <label className="field">
            <span>Tax on the service charge</span>
            <TaxRateSelect
              rates={rates.data ?? []}
              value={rateId}
              onChange={(v) => {
                setRateId(v);
                touch();
              }}
              none="Not taxed"
            />
          </label>
          <label className="field">
            <span>Tax code (optional)</span>
            <input value={taxCode} onChange={(e) => setTaxCode(e.target.value)} maxLength={20} className="mono" />
          </label>
          <label className="field">
            <span>Discounts above this % need a manager</span>
            <input value={approval} onChange={(e) => setApproval(e.target.value)} inputMode="decimal" className={Number.isFinite(apBps) ? "" : "invalid"} />
          </label>
          <label className="check">
            <input type="checkbox" checked={qr} onChange={(e) => setQr(e.target.checked)} />
            Guests may order from the table's QR code (a waiter accepts their items)
          </label>
          <label className="check">
            <input type="checkbox" checked={central} onChange={(e) => setCentral(e.target.checked)} />
            Central kitchen: the other outlets send indents here, and it dispatches to them
          </label>
          <div className="span2 row">
            <button className="primary" disabled={!valid || save.isPending}>
              Save
            </button>
            {saved && <span className="ok-text">Saved.</span>}
          </div>
        </form>
      )}
    </section>
  );
}

function TableQRCodes() {
  const { sid, store } = useOutlet();
  const qc = useQueryClient();
  const tables = useQuery({ queryKey: ["restaurant", "tables", sid], queryFn: () => api.restaurant.tables(sid) });
  const settings = useQuery({ queryKey: ["restaurant", "settings", sid], queryFn: () => api.restaurant.settings(sid) });
  const [show, setShow] = useState<string | null>(null);
  const make = useMutation({
    mutationFn: (t: Table) => api.restaurant.newTableQR(sid, t.id),
    onSuccess: (r) => {
      qc.setQueryData<Table[]>(["restaurant", "tables", sid], (old) => old?.map((t) => (t.id === r.tableId ? { ...t, qrToken: r.token } : t)));
      setShow(r.tableId);
    },
  });
  const print = useMutation({ mutationFn: (t: Table) => printTableQR(t, store?.name ?? "") });
  const list = (tables.data ?? []).filter((t) => t.active);
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="section-head">
        <h2>Table QR codes</h2>
        <span className="muted small">Print one per table. Guests scan it to see the menu{settings.data?.qrOrdering ? " and order" : ""}.</span>
      </div>
      {settings.data && !settings.data.qrOrdering && <p className="muted small">QR ordering is off: guests can only see the menu. Turn it on above to let them order.</p>}
      <ErrorBanner error={tables.error ?? make.error ?? print.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Table</th>
            <th>Area</th>
            <th>Guest link</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((t) => (
            <tr key={t.id}>
              <td className="strong">{t.name}</td>
              <td>{t.area}</td>
              <td>
                {t.qrToken ? (
                  <>
                    <span className="mono small">{guestUrl(t.qrToken)}</span>
                    {show === t.id && (
                      <div style={{ marginTop: 8 }}>
                        <QrCode text={guestUrl(t.qrToken)} size={160} label={`QR code for table ${t.name}`} />
                      </div>
                    )}
                  </>
                ) : (
                  <span className="muted">No code yet</span>
                )}
              </td>
              <td className="actions">
                {t.qrToken ? (
                  <>
                    <button className="small" onClick={() => setShow(show === t.id ? null : t.id)}>
                      {show === t.id ? "Hide" : "Show"}
                    </button>
                    <button className="small primary" disabled={print.isPending} onClick={() => print.mutate(t)}>
                      Print
                    </button>
                    <button
                      className="small"
                      disabled={make.isPending}
                      onClick={() => confirm(`Make a new code for table ${t.name}? The printed one stops working.`) && make.mutate(t)}
                    >
                      New code
                    </button>
                  </>
                ) : (
                  <button className="small primary" disabled={make.isPending} onClick={() => make.mutate(t)}>
                    Make QR code
                  </button>
                )}
              </td>
            </tr>
          ))}
          {tables.data && list.length === 0 && (
            <tr>
              <td colSpan={4} className="empty">
                No tables yet. Add them under Stock → Tables.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

/** A card for the table: outlet, table name, the QR code and its link. */
function printTableQR(t: Table, storeName: string): Promise<void> {
  const url = guestUrl(t.qrToken ?? "");
  return printHtml(
    `<!doctype html><html><head><meta charset="utf-8"><title>Table ${esc(t.name)}</title><style>
body{font:14px/1.4 system-ui,sans-serif;margin:12mm;text-align:center}h1{font-size:22px;margin:0 0 4px}
.qr{width:60mm;height:60mm;margin:8mm auto}.url{font:11px monospace;word-break:break-all;color:#444}</style></head><body>
<div>${esc(storeName)}</div><h1>Table ${esc(t.name)}</h1><div>Scan to see the menu and order</div>
<img class="qr" alt="" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg(url))}">
<div class="url">${esc(url)}</div></body></html>`,
    { silent: false },
  );
}
