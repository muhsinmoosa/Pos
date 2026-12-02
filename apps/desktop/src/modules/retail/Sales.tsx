import type { PaymentMethod, Refund, Sale } from "@pos/api-client";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { Pager } from "../../components/Pager";
import { api, uuid } from "../../lib/api";
import { isApprovalCancelled, useApproval } from "../../lib/approval";
import { dateTime, isFractionalUnit, isoDate, money, pct, qty, roundQty } from "../../lib/format";
import { methodLabel } from "../../lib/receipt";
import { useSession } from "../../lib/session";
import { ExchangeDialog } from "./Exchange";
import { creditNoteHtml, invoiceHtml, invoiceTitle } from "./invoice";
import { DocPreview, PrintDocButton } from "./InvoiceView";
import { saleError, variantLabel } from "./till";

const LIMIT = 50;

const statusLabel: Record<Sale["status"], string> = {
  completed: "Completed",
  refunded: "Refunded",
  partially_refunded: "Part refunded",
  quote: "Quote",
};

/** How money goes back to a customer: the core methods; "account" only for sales with a customer. */
export function refundMethods(sale: Sale): PaymentMethod[] {
  const base: PaymentMethod[] = ["cash", "card", "upi", "other"];
  return sale.customerId ? [...base, "account"] : base;
}

/** Account sales go back on the account; others the way the customer paid. */
export function defaultRefundMethod(sale: Sale): PaymentMethod {
  if (sale.customerId && sale.payments.some((p) => p.method === "account")) return "account";
  const first = sale.payments.find((p) => p.method !== "exchange" && p.method !== "account")?.method;
  return (first as PaymentMethod | undefined) ?? "cash";
}

/** Shows an error unless the cashier just closed the manager-PIN prompt. */
const shown = (e: unknown) => (e && !isApprovalCancelled(e) ? saleError(e) : null);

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
            <th>Customer</th>
            <th className="num">Items</th>
            <th>Payment</th>
            <th className="num">Total</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {sales.data?.items.map((s) => (
            <tr key={s.id} className="clickable" onClick={() => setOpenId(s.id)}>
              <td className="mono strong">
                {s.receiptNo}
                {s.exchangeOf && <span className="badge">exchange</span>}
              </td>
              <td>{dateTime(s.occurredAt, store.timezone)}</td>
              <td>{s.cashierName}</td>
              <td>{s.customerName}</td>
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
              <td colSpan={8} className="empty">
                No sales in this period.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {sales.data && <Pager offset={offset} limit={LIMIT} total={sales.data.total} onChange={setOffset} />}
      {openId && <SaleDetail sid={sid} id={openId} onClose={() => setOpenId(null)} onOpen={setOpenId} />}
    </div>
  );
}

function SaleDetail({ sid, id, onClose, onOpen }: { sid: string; id: string; onClose: () => void; onOpen: (id: string) => void }) {
  const { store, business, currency } = useSession();
  const sale = useQuery({ queryKey: ["sale", sid, id], queryFn: () => api.retail.sale(sid, id) });
  const [refunding, setRefunding] = useState(false);
  const [exchanging, setExchanging] = useState(false);
  const [preview, setPreview] = useState<{ title: string; html: string } | null>(null);
  const s = sale.data;
  const m = (v: number) => money(v, currency);
  const refundable = s?.lines.some((l) => l.quantity - l.refundedQuantity > 0);
  const extras = { timezone: store?.timezone, storePhone: store?.phone, footer: business?.receiptFooter };
  const otherDisc = s ? s.discount - (s.promoDiscount ?? 0) - (s.billDiscount ?? 0) : 0;

  return (
    <Modal
      title={s ? `${invoiceTitle(s)} ${s.receiptNo}` : "Sale"}
      onClose={onClose}
      wide
      footer={
        s && (
          <>
            <PrintDocButton html={invoiceHtml(s, extras)} />
            <button onClick={() => setPreview({ title: s.receiptNo, html: invoiceHtml(s, extras) })}>Preview</button>
            <div className="spacer" />
            {refundable && <button onClick={() => setExchanging(true)}>Exchange…</button>}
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
            {s.customerName && (
              <span>
                Customer: {s.customerName} {s.customerPhone}
                {s.customerTaxId && ` · ${s.seller?.taxIdLabel || "Tax ID"} ${s.customerTaxId}`}
              </span>
            )}
            {s.placeOfSupply && s.seller?.taxId && <span>Place of supply: {s.placeOfSupply}</span>}
            <span className={`badge ${s.status === "completed" ? "ok" : "warn"}`}>{statusLabel[s.status]}</span>
            {s.exchangeOf && (
              <button className="small" onClick={() => onOpen(s.exchangeOf!)}>
                Exchange of an earlier sale
              </button>
            )}
          </div>
          <table className="table compact">
            <thead>
              <tr>
                <th>Item</th>
                <th>Code</th>
                <th className="num">Qty</th>
                <th className="num">Price</th>
                <th className="num">Disc.</th>
                <th className="num">Tax</th>
                <th className="num">Total</th>
                <th className="num">Refunded</th>
              </tr>
            </thead>
            <tbody>
              {s.lines.map((l) => {
                const variant = variantLabel(l.attributes);
                return (
                  <tr key={l.id}>
                    <td>
                      {l.name}
                      {variant && !l.name.includes(variant) && <span className="muted"> ({variant})</span>}
                      {l.pack && (
                        <div className="muted small">
                          {qty(l.pack.count)} × {l.pack.label || `pack of ${qty(l.pack.size)}`} @ {m(l.pack.price)}
                        </div>
                      )}
                      {l.promotions?.map((p) => (
                        <div key={p.id} className="ok-text small">
                          {p.name} −{m(p.amount)}
                        </div>
                      ))}
                    </td>
                    <td className="mono muted small">{l.taxCode}</td>
                    <td className="num">{qty(l.quantity, l.unit)}</td>
                    <td className="num">{m(l.unitPrice)}</td>
                    <td className="num">{l.discount + l.billDiscount ? m(l.discount + l.billDiscount) : ""}</td>
                    <td className="num muted">
                      {m(l.tax)}
                      <div className="small">{l.taxRateName || pct(l.taxRateBps)}</div>
                    </td>
                    <td className="num strong">{m(l.total)}</td>
                    <td className="num">{l.refundedQuantity ? qty(l.refundedQuantity, l.unit) : ""}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="grid2">
            <dl className="totals">
              <dt>Subtotal</dt>
              <dd>{m(s.subtotal)}</dd>
              {s.promoDiscount > 0 && <Row label="Offers" value={`−${m(s.promoDiscount)}`} />}
              {otherDisc > 0 && <Row label="Item discounts" value={`−${m(otherDisc)}`} />}
              {s.billDiscount > 0 && <Row label="Bill discount" value={`−${m(s.billDiscount)}`} />}
              {s.taxSummary?.map((t) => <Row key={`${t.name}${t.rateBps}`} label={`${t.name} ${pct(t.rateBps)}`} value={m(t.amount)} />)}
              <dt>Tax</dt>
              <dd>{m(s.tax)}</dd>
              {s.roundOff !== 0 && <Row label="Round off" value={`${s.roundOff > 0 ? "+" : "−"}${m(Math.abs(s.roundOff))}`} />}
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
                <Row key={i} label={`${methodLabel[p.method]}${p.reference ? ` (${p.reference})` : ""}`} value={m(p.amount)} />
              ))}
              <dt>Paid</dt>
              <dd>{m(s.paid)}</dd>
              <dt>Change</dt>
              <dd>{m(s.change)}</dd>
              {s.couponCodes?.length > 0 && <Row label="Coupons" value={s.couponCodes.join(", ")} />}
            </dl>
          </div>
          {s.refunds.length > 0 && (
            <>
              <h3>Credit notes</h3>
              <table className="table compact">
                <tbody>
                  {s.refunds.map((r) => (
                    <tr key={r.id}>
                      <td className="mono strong">{r.creditNoteNo}</td>
                      <td>{dateTime(r.createdAt, store?.timezone)}</td>
                      <td>
                        {r.credited > 0 ? `Exchange${r.amount - r.credited > 0 ? ` + ${methodLabel[r.method]}` : ""}` : methodLabel[r.method]}
                      </td>
                      <td className="muted">{r.reason}</td>
                      <td className="num strong">−{m(r.amount)}</td>
                      <td>
                        <PrintDocButton className="small" html={creditNoteHtml(s, r, extras)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
      {refunding && s && <RefundDialog sid={sid} sale={s} onClose={() => setRefunding(false)} />}
      {exchanging && s && (
        <ExchangeDialog
          sid={sid}
          sale={s}
          onClose={() => setExchanging(false)}
          onDone={(newSaleId) => {
            setExchanging(false);
            onOpen(newSaleId);
          }}
        />
      )}
      {preview && (
        <Modal title={preview.title} onClose={() => setPreview(null)}>
          <DocPreview html={preview.html} title={preview.title} height={560} />
        </Modal>
      )}
    </Modal>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );
}

/** Return quantities per line of a sale (shared by refunds and exchanges). */
export function useReturnLines(sale: Sale) {
  const [qtys, setQtys] = useState<Record<string, string>>({});
  const parsed = sale.lines.map((l) => {
    const max = roundQty(l.quantity - l.refundedQuantity);
    const n = roundQty(Number(qtys[l.id] || 0));
    const ok = Number.isFinite(n) && n >= 0 && n <= max && (isFractionalUnit(l.unit) || Number.isInteger(n));
    return { l, max, n: ok ? n : 0, ok };
  });
  return {
    qtys,
    setQtys,
    parsed,
    lines: parsed.filter((p) => p.ok && p.n > 0).map((p) => ({ lineId: p.l.id, quantity: p.n })),
    /** What the server will give back, roughly: each line's total pro rata (it adds its own round-off). */
    estimate: parsed.reduce((s, p) => s + Math.round((p.l.total * p.n) / p.l.quantity), 0),
    invalid: parsed.some((p) => !p.ok),
  };
}

export function ReturnTable({ r }: { r: ReturnType<typeof useReturnLines> }) {
  return (
    <table className="table compact">
      <thead>
        <tr>
          <th>Item</th>
          <th className="num">Sold</th>
          <th className="num">Returnable</th>
          <th className="num">Return qty</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {r.parsed.map(({ l, max, ok }) => (
          <tr key={l.id}>
            <td>
              {l.name}
              {variantLabel(l.attributes) && !l.name.includes(variantLabel(l.attributes)) && (
                <span className="muted"> ({variantLabel(l.attributes)})</span>
              )}
            </td>
            <td className="num">{qty(l.quantity, l.unit)}</td>
            <td className="num">{qty(max, l.unit)}</td>
            <td className="num">
              <input
                className={`qty-input${ok ? "" : " invalid"}`}
                inputMode="decimal"
                disabled={max <= 0}
                value={r.qtys[l.id] ?? ""}
                placeholder="0"
                onChange={(e) => r.setQtys((q) => ({ ...q, [l.id]: e.target.value }))}
              />
            </td>
            <td>
              <button className="small" disabled={max <= 0} onClick={() => r.setQtys((q) => ({ ...q, [l.id]: String(max) }))}>
                All
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RefundDialog({ sid, sale, onClose }: { sid: string; sale: Sale; onClose: () => void }) {
  const qc = useQueryClient();
  const { store, business, currency } = useSession();
  const approve = useApproval();
  const ret = useReturnLines(sale);
  const [method, setMethod] = useState<PaymentMethod>(() => defaultRefundMethod(sale));
  const [reason, setReason] = useState("");
  const [restock, setRestock] = useState(true);
  // Stable id for this dialog: a retried submit is idempotent on the server.
  const [refundId] = useState(uuid);
  const [done, setDone] = useState<Refund | null>(null);

  const m = useMutation({
    mutationFn: () =>
      approve(
        (pin) =>
          api.retail.refund(sid, sale.id, {
            id: refundId,
            lines: ret.lines,
            method,
            reason: reason.trim() || undefined,
            restock,
            approvalPin: pin,
          }),
        `Refund on ${sale.receiptNo}`,
      ),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["sale", sid, sale.id] });
      void qc.invalidateQueries({ queryKey: ["sales", sid] });
      void qc.invalidateQueries({ queryKey: ["inventory", sid] });
      if (sale.customerId) void qc.invalidateQueries({ queryKey: ["customer"] });
      setDone(r);
    },
  });
  const err = shown(m.error);

  if (done) {
    const html = creditNoteHtml(sale, done, { timezone: store?.timezone, storePhone: store?.phone, footer: business?.receiptFooter });
    return (
      <Modal
        title={`Credit note ${done.creditNoteNo}`}
        onClose={onClose}
        footer={
          <>
            <PrintDocButton html={html} />
            <button className="primary" onClick={onClose} autoFocus>
              Done
            </button>
          </>
        }
      >
        <p>
          Refunded <strong>{money(done.amount, currency)}</strong> by {methodLabel[done.method]}.
        </p>
        <DocPreview html={html} title={done.creditNoteNo} />
      </Modal>
    );
  }

  return (
    <Modal
      title={`Refund ${sale.receiptNo}`}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="muted">
            Estimated refund: <strong>{money(ret.estimate, currency)}</strong>
          </span>
          <div className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="danger" disabled={!ret.lines.length || ret.invalid || m.isPending} onClick={() => m.mutate()}>
            {m.isPending ? "Refunding…" : "Refund"}
          </button>
        </>
      }
    >
      <ReturnTable r={ret} />
      <div className="grid2">
        <label className="field">
          <span>Refund method</span>
          <select value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
            {refundMethods(sale).map((k) => (
              <option key={k} value={k}>
                {k === "account" ? `Off ${sale.customerName || "the customer"}'s account` : methodLabel[k]}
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
      <p className="muted small">Cashiers without refund rights are asked for a manager's PIN.</p>
      {err && <div className="banner error">{err}</div>}
    </Modal>
  );
}
