import type { PaymentMethod, Sale } from "@pos/api-client";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { Pager } from "../../components/Pager";
import { PrintButton } from "../../components/Receipt";
import { api, uuid } from "../../lib/api";
import { dateTime, isFractionalUnit, isoDate, money, qty, roundQty } from "../../lib/format";
import { methodLabel, receiptFromSale } from "../../lib/receipt";
import { useSession } from "../../lib/session";

const LIMIT = 50;

const statusLabel: Record<Sale["status"], string> = {
  completed: "Completed",
  refunded: "Refunded",
  partially_refunded: "Part refunded",
};

export function SalesPage() {
  const { store, currency } = useSession();
  const sid = store?.id ?? "";
  const today = isoDate(new Date(), store?.timezone);
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => (setSearch(q), setOffset(0)), 250);
    return () => clearTimeout(t);
  }, [q]);

  // from/to are calendar dates (YYYY-MM-DD) in the store's timezone, inclusive.
  const sales = useQuery({
    queryKey: ["sales", sid, from, to, search, offset],
    queryFn: () => api.retail.sales(sid, { from: from || undefined, to: to || undefined, q: search || undefined, limit: LIMIT, offset }),
    enabled: !!sid,
    placeholderData: keepPreviousData,
  });

  if (!store) return <div className="empty">Select a store.</div>;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Sales</h1>
        <span className="muted">{store.name}</span>
      </div>
      <div className="filters">
        <label className="inline">
          From <input type="date" value={from} max={to || undefined} onChange={(e) => (setFrom(e.target.value), setOffset(0))} />
        </label>
        <label className="inline">
          To <input type="date" value={to} min={from || undefined} onChange={(e) => (setTo(e.target.value), setOffset(0))} />
        </label>
        <input className="search" placeholder="Receipt no. or customer" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <ErrorBanner error={sales.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Receipt</th>
            <th>Time</th>
            <th>Cashier</th>
            <th className="num">Items</th>
            <th>Payment</th>
            <th className="num">Total</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {sales.data?.items.map((s) => (
            <tr key={s.id} className="clickable" onClick={() => setOpenId(s.id)}>
              <td className="mono strong">{s.receiptNo}</td>
              <td>{dateTime(s.occurredAt, store.timezone)}</td>
              <td>{s.cashierName}</td>
              <td className="num">{s.lines.length}</td>
              <td>{s.payments.map((p) => methodLabel[p.method]).join(" + ")}</td>
              <td className="num strong">{money(s.total, currency)}</td>
              <td>
                <span className={`badge ${s.status === "completed" ? "ok" : "warn"}`}>{statusLabel[s.status]}</span>
              </td>
            </tr>
          ))}
          {sales.data?.items.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                No sales in this period.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {sales.data && <Pager offset={offset} limit={LIMIT} total={sales.data.total} onChange={setOffset} />}
      {openId && <SaleDetail sid={sid} id={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}

function SaleDetail({ sid, id, onClose }: { sid: string; id: string; onClose: () => void }) {
  const { store, business, currency } = useSession();
  const sale = useQuery({ queryKey: ["sale", sid, id], queryFn: () => api.retail.sale(sid, id) });
  const [refunding, setRefunding] = useState(false);
  const s = sale.data;
  const m = (v: number) => money(v, currency);
  const refundable = s?.lines.some((l) => l.quantity - l.refundedQuantity > 0);

  return (
    <Modal
      title={s ? `Sale ${s.receiptNo}` : "Sale"}
      onClose={onClose}
      wide
      footer={
        s &&
        store && (
          <>
            <PrintButton r={receiptFromSale(s, store, business)} />
            <div className="spacer" />
            {refundable && (
              <button className="danger" onClick={() => setRefunding(true)}>
                Refund…
              </button>
            )}
          </>
        )
      }
    >
      <ErrorBanner error={sale.error} />
      {s && (
        <>
          <div className="meta">
            <span>{dateTime(s.occurredAt, store?.timezone)}</span>
            <span>Cashier: {s.cashierName}</span>
            {s.customerName && <span>Customer: {s.customerName} {s.customerPhone}</span>}
            <span className={`badge ${s.status === "completed" ? "ok" : "warn"}`}>{statusLabel[s.status]}</span>
          </div>
          <table className="table compact">
            <thead>
              <tr>
                <th>Item</th>
                <th className="num">Qty</th>
                <th className="num">Price</th>
                <th className="num">Disc.</th>
                <th className="num">Tax</th>
                <th className="num">Total</th>
                <th className="num">Refunded</th>
              </tr>
            </thead>
            <tbody>
              {s.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.name}</td>
                  <td className="num">{qty(l.quantity, l.unit)}</td>
                  <td className="num">{m(l.unitPrice)}</td>
                  <td className="num">{l.discount ? m(l.discount) : ""}</td>
                  <td className="num muted">{m(l.tax)}</td>
                  <td className="num strong">{m(l.total)}</td>
                  <td className="num">{l.refundedQuantity ? qty(l.refundedQuantity, l.unit) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="grid2">
            <dl className="totals">
              <dt>Subtotal</dt>
              <dd>{m(s.subtotal)}</dd>
              <dt>Discount</dt>
              <dd>−{m(s.discount)}</dd>
              <dt>Tax</dt>
              <dd>{m(s.tax)}</dd>
              <dt className="grand">Total</dt>
              <dd className="grand">{m(s.total)}</dd>
              {s.refunded > 0 && (
                <>
                  <dt>Refunded</dt>
                  <dd className="error-text">−{m(s.refunded)}</dd>
                </>
              )}
            </dl>
            <dl className="totals">
              {s.payments.map((p, i) => (
                <PaymentRow key={i} label={`${methodLabel[p.method]}${p.reference ? ` (${p.reference})` : ""}`} value={m(p.amount)} />
              ))}
              <dt>Paid</dt>
              <dd>{m(s.paid)}</dd>
              <dt>Change</dt>
              <dd>{m(s.change)}</dd>
            </dl>
          </div>
          {s.refunds.length > 0 && (
            <>
              <h3>Refunds</h3>
              <table className="table compact">
                <tbody>
                  {s.refunds.map((r) => (
                    <tr key={r.id}>
                      <td>{dateTime(r.createdAt, store?.timezone)}</td>
                      <td>{methodLabel[r.method]}</td>
                      <td className="muted">{r.reason}</td>
                      <td className="num strong">−{m(r.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
      {refunding && s && <RefundDialog sid={sid} sale={s} onClose={() => setRefunding(false)} />}
    </Modal>
  );
}

function PaymentRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );
}

function RefundDialog({ sid, sale, onClose }: { sid: string; sale: Sale; onClose: () => void }) {
  const qc = useQueryClient();
  const { currency } = useSession();
  const [qtys, setQtys] = useState<Record<string, string>>({});
  const [method, setMethod] = useState<PaymentMethod>(sale.payments[0]?.method ?? "cash");
  const [reason, setReason] = useState("");
  const [restock, setRestock] = useState(true);
  // Stable id for this dialog: a retried submit is idempotent on the server.
  const [refundId] = useState(uuid);

  const parsed = sale.lines.map((l) => {
    const max = roundQty(l.quantity - l.refundedQuantity);
    const n = roundQty(Number(qtys[l.id] || 0));
    const ok = Number.isFinite(n) && n >= 0 && n <= max && (isFractionalUnit(l.unit) || Number.isInteger(n));
    return { l, max, n: ok ? n : 0, ok };
  });
  const lines = parsed.filter((p) => p.ok && p.n > 0).map((p) => ({ lineId: p.l.id, quantity: p.n }));
  const estimate = parsed.reduce((s, p) => s + Math.round((p.l.total * p.n) / p.l.quantity), 0);
  const invalid = parsed.some((p) => !p.ok);

  const m = useMutation({
    mutationFn: () => api.retail.refund(sid, sale.id, { id: refundId, lines, method, reason: reason.trim() || undefined, restock }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["sale", sid, sale.id] });
      void qc.invalidateQueries({ queryKey: ["sales", sid] });
      void qc.invalidateQueries({ queryKey: ["inventory", sid] });
      onClose();
    },
  });

  return (
    <Modal
      title={`Refund ${sale.receiptNo}`}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="muted">Estimated refund: <strong>{money(estimate, currency)}</strong></span>
          <div className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="danger" disabled={!lines.length || invalid || m.isPending} onClick={() => m.mutate()}>
            {m.isPending ? "Refunding…" : "Refund"}
          </button>
        </>
      }
    >
      <table className="table compact">
        <thead>
          <tr>
            <th>Item</th>
            <th className="num">Sold</th>
            <th className="num">Refundable</th>
            <th className="num">Refund qty</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {parsed.map(({ l, max, ok }) => (
            <tr key={l.id}>
              <td>{l.name}</td>
              <td className="num">{qty(l.quantity, l.unit)}</td>
              <td className="num">{qty(max, l.unit)}</td>
              <td className="num">
                <input
                  className={`qty-input${ok ? "" : " invalid"}`}
                  inputMode="decimal"
                  disabled={max <= 0}
                  value={qtys[l.id] ?? ""}
                  placeholder="0"
                  onChange={(e) => setQtys((q) => ({ ...q, [l.id]: e.target.value }))}
                />
              </td>
              <td>
                <button className="small" disabled={max <= 0} onClick={() => setQtys((q) => ({ ...q, [l.id]: String(max) }))}>
                  All
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="grid2">
        <label className="field">
          <span>Refund method</span>
          <select value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
            {(Object.keys(methodLabel) as PaymentMethod[]).map((k) => (
              <option key={k} value={k}>
                {methodLabel[k]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Reason</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Damaged, wrong item…" />
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} />
        Put items back in stock
      </label>
      <ErrorBanner error={m.error} />
    </Modal>
  );
}
