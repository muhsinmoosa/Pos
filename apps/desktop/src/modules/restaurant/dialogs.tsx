import { parseMoney, toMoneyInput, type PaymentMethod, type RestaurantOrder } from "@pos/api-client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api, errorMessage } from "../../lib/api";
import { dateTime, pct, qty } from "../../lib/format";
import { orderPlace, payLabel, pctToBps, typeLabel, useOutlet } from "./common";
import { billLines, printBill, taxBreakdown } from "./print";

/** Asks for a reason (void a sent item, cancel an order, reject an online order). */
export function ReasonModal({
  title,
  help,
  presets = [],
  confirmLabel,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  title: string;
  help?: string;
  presets?: string[];
  confirmLabel: string;
  busy?: boolean;
  error?: unknown;
  onClose: () => void;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const ok = reason.trim().length > 0 && !busy;
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Back</button>
          <button className="danger" disabled={!ok} onClick={() => onConfirm(reason.trim())} data-testid="reason-confirm">
            {confirmLabel}
          </button>
        </>
      }
    >
      {help && <p className="muted">{help}</p>}
      {presets.length > 0 && (
        <div className="seg">
          {presets.map((r) => (
            <button key={r} className={reason === r ? "active" : ""} onClick={() => setReason(r)}>
              {r}
            </button>
          ))}
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onConfirm(reason.trim());
        }}
      >
        <label className="field">
          <span>Reason</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} autoFocus name="reason" />
        </label>
      </form>
      <ErrorBanner error={error} />
    </Modal>
  );
}

/** On-screen bill: lines, discount, GST by rate, totals and payments (server numbers). */
export function BillView({ order: o }: { order: RestaurantOrder }) {
  const { m, store, pricesIncludeTax } = useOutlet();
  const gst = taxBreakdown(o, pricesIncludeTax).filter((t) => t.rateBps > 0);
  return (
    <div className="receipt" data-testid="bill-view">
      <div className="receipt-head">
        <strong>{store?.name}</strong>
        <div>
          {o.orderNo} · {typeLabel[o.type]} · {orderPlace(o)}
          {o.covers ? ` · ${o.covers} pax` : ""}
        </div>
        <div className="muted">{dateTime(o.billedAt ?? o.createdAt, store?.timezone)}</div>
      </div>
      <table className="receipt-lines">
        <tbody>
          {billLines(o).map((l, i) => (
            <tr key={i}>
              <td>
                {l.name}
                <div className="muted small">
                  {qty(l.quantity)} × {m(l.unitPrice)}
                </div>
              </td>
              <td className="num">{m(l.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="totals">
        <dt>Subtotal</dt>
        <dd>{m(o.subtotal)}</dd>
        {o.discount > 0 && (
          <>
            <dt>Discount {pct(o.discountBps)}</dt>
            <dd>−{m(o.discount)}</dd>
          </>
        )}
        {gst.map((t) => (
          <Fragment key={t.rateBps}>
            <dt className="small">
              GST {pct(t.rateBps)} on {m(t.taxable)}
            </dt>
            <dd className="small">{m(t.tax)}</dd>
          </Fragment>
        ))}
        <dt>Tax{pricesIncludeTax ? " (incl.)" : ""}</dt>
        <dd>{m(o.tax)}</dd>
        <dt className="grand">Total</dt>
        <dd className="grand">{m(o.total)}</dd>
        {o.payments.map((p) => (
          <Fragment key={p.id}>
            <dt>{payLabel[p.method] ?? p.method}</dt>
            <dd>{m(p.amount)}</dd>
          </Fragment>
        ))}
        {o.change > 0 && (
          <>
            <dt>Change</dt>
            <dd>{m(o.change)}</dd>
          </>
        )}
        {o.status === "billed" && o.paid > 0 && (
          <>
            <dt className="strong">Balance</dt>
            <dd className="strong">{m(o.balance)}</dd>
          </>
        )}
      </dl>
    </div>
  );
}

export function PrintBillButton({ order, className, label = "Print bill" }: { order: RestaurantOrder; className?: string; label?: string }) {
  const { store, business } = useOutlet();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!store) return null;
  return (
    <>
      <button
        className={className}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await printBill(order, store, business);
          } catch (e) {
            setErr(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Printing…" : label}
      </button>
      {err && <span className="error-text">{err}</span>}
    </>
  );
}

/**
 * Bill: optional discount % (billing counter and managers), then the bill is printed. On a billed order it can be
 * printed again or the discount changed (billing again).
 */
export function BillModal({
  order,
  onClose,
  onUpdated,
  onPay,
}: {
  order: RestaurantOrder;
  onClose: () => void;
  onUpdated: (o: RestaurantOrder) => void;
  onPay?: () => void;
}) {
  const { sid, store, business, perm } = useOutlet();
  const [discText, setDiscText] = useState(order.discountBps ? String(order.discountBps / 100) : "");
  const bps = discText.trim() ? pctToBps(discText) : 0;
  const valid = Number.isFinite(bps);
  const needsBill = order.status === "open" || bps !== order.discountBps;
  const bill = useMutation({
    mutationFn: () => api.restaurant.bill(sid, order.id, bps),
    onSuccess: (o) => {
      onUpdated(o);
      if (store) printBill(o, store, business).catch(() => undefined);
    },
  });
  return (
    <Modal
      title={order.status === "open" ? "Bill" : `Bill ${order.orderNo}`}
      onClose={onClose}
      wide
      footer={
        <>
          {needsBill ? (
            <button className="primary lg" disabled={!valid || bill.isPending} onClick={() => bill.mutate()} data-testid="bill-print">
              {bill.isPending ? "Billing…" : order.status === "open" ? "Bill & print" : "Apply discount & print"}
            </button>
          ) : (
            <PrintBillButton order={order} className="primary lg" />
          )}
          {order.status === "billed" && perm.settle && onPay && (
            <button className="pay-btn" onClick={onPay} disabled={needsBill}>
              Take payment
            </button>
          )}
        </>
      }
    >
      <div className="grid2 top">
        <div>
          {perm.settle ? (
            <label className="field">
              <span>Discount % (0 for none)</span>
              <input
                className={`xl-input${valid ? "" : " invalid"}`}
                inputMode="decimal"
                value={discText}
                onChange={(e) => setDiscText(e.target.value)}
                placeholder="0"
                autoFocus
                name="discount"
              />
            </label>
          ) : (
            <p className="muted">Discounts are given at the billing counter.</p>
          )}
          {perm.settle && (
            <div className="quick-cash">
              {[0, 5, 10, 15, 20].map((p) => (
                <button key={p} className="pad-btn" onClick={() => setDiscText(p ? String(p) : "")}>
                  {p ? `${p}%` : "None"}
                </button>
              ))}
            </div>
          )}
          {needsBill && order.status === "billed" && <p className="warn-text small">The new discount applies when you bill again.</p>}
          <ErrorBanner error={bill.error} />
        </div>
        <BillView order={order} />
      </div>
    </Modal>
  );
}

const METHODS: PaymentMethod[] = ["cash", "card", "upi", "other"];

/** Round cash suggestions: the next multiples of common notes above the amount due. */
function quickCash(due: number, currency: string): number[] {
  const unit = parseMoney("1", currency);
  const notes = [10, 20, 50, 100, 200, 500, 1000, 2000].map((n) => n * unit);
  const out = new Set<number>([due]);
  for (const n of notes) {
    const v = Math.ceil(due / n) * n;
    if (v > due) out.add(v);
    if (out.size >= 5) break;
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Payments on a billed order. Each payment is saved at once (split payments add up on the server); only cash can be
 * more than what is due (change). Paid in full closes the order and frees the table.
 */
export function PayModal({
  order,
  onClose,
  onUpdated,
  onDone,
}: {
  order: RestaurantOrder;
  onClose: () => void;
  onUpdated: (o: RestaurantOrder) => void;
  onDone: () => void;
}) {
  const { sid, m, currency } = useOutlet();
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [amountText, setAmountText] = useState(toMoneyInput(order.balance, currency));
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const due = order.balance;
  const amount = amountText.trim() ? parseMoney(amountText, currency) : NaN;
  const quick = useMemo(() => quickCash(due, currency), [due, currency]);
  const pay = useMutation({
    mutationFn: () => api.restaurant.pay(sid, order.id, { method, amount, reference: reference.trim() || undefined }),
    onSuccess: (o) => {
      onUpdated(o);
      setReference("");
      setMethod("cash");
      setAmountText(toMoneyInput(o.balance, currency));
      amountRef.current?.focus();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const submit = () => {
    if (pay.isPending) return;
    if (!Number.isFinite(amount) || amount <= 0) return setError("Enter an amount.");
    if (method !== "cash" && amount > due) return setError(`${payLabel[method]} can't be more than the amount due (${m(due)}).`);
    setError(null);
    pay.mutate();
  };
  const paid = order.status === "paid";

  if (paid)
    return (
      <Modal
        title={`Paid — ${order.orderNo}`}
        onClose={onDone}
        footer={
          <>
            <PrintBillButton order={order} />
            <button className="primary lg" onClick={onDone} autoFocus>
              Done
            </button>
          </>
        }
      >
        {order.change > 0 && (
          <div className="change-due" data-testid="change-due">
            Change due <strong>{m(order.change)}</strong>
          </div>
        )}
        <BillView order={order} />
      </Modal>
    );

  return (
    <Modal
      title={`Payment — ${m(due)} due`}
      onClose={() => !pay.isPending && onClose()}
      wide
      footer={
        <button className="primary xl" onClick={submit} disabled={pay.isPending} data-testid="pay-submit">
          {pay.isPending ? "Saving…" : Number.isFinite(amount) && amount < due ? "Add payment (Enter)" : "Complete (Enter)"}
        </button>
      }
    >
      <div
        className="pay"
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          } else if (e.altKey && /^[1-4]$/.test(e.key)) {
            e.preventDefault();
            setMethod(METHODS[Number(e.key) - 1]);
          }
        }}
      >
        <div className="pay-methods">
          {METHODS.map((x, i) => (
            <button
              key={x}
              className={`method-btn${x === method ? " active" : ""}`}
              onClick={() => {
                setMethod(x);
                if (x !== "cash") setAmountText(toMoneyInput(due, currency));
                amountRef.current?.focus();
              }}
            >
              {payLabel[x]}
              <kbd>Alt+{i + 1}</kbd>
            </button>
          ))}
        </div>
        <div className="pay-main">
          <label className="field">
            <span>{method === "cash" ? "Cash tendered" : `${payLabel[method]} amount`}</span>
            <input
              ref={amountRef}
              className="xl-input"
              inputMode="decimal"
              value={amountText}
              onChange={(e) => setAmountText(e.target.value)}
              onFocus={(e) => e.target.select()}
              autoFocus
              name="amount"
            />
          </label>
          {method === "cash" ? (
            <div className="quick-cash">
              {quick.map((v) => (
                <button key={v} className="pad-btn" onClick={() => setAmountText(toMoneyInput(v, currency))}>
                  {m(v)}
                </button>
              ))}
            </div>
          ) : (
            <label className="field">
              <span>Reference (optional)</span>
              <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Txn / approval no." />
            </label>
          )}
          {order.payments.length > 0 && (
            <table className="table compact">
              <tbody>
                {order.payments.map((p) => (
                  <tr key={p.id}>
                    <td>{payLabel[p.method] ?? p.method}</td>
                    <td className="muted">{p.reference}</td>
                    <td className="num">{m(p.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <dl className="totals big">
            <dt>Total</dt>
            <dd>{m(order.total)}</dd>
            <dt>Paid so far</dt>
            <dd>{m(order.paid)}</dd>
            <dt>{Number.isFinite(amount) && amount >= due ? "Change" : "Still due after this"}</dt>
            <dd className={Number.isFinite(amount) && amount >= due ? "ok-text" : "error-text"}>
              {m(Number.isFinite(amount) ? Math.abs(due - amount) : due)}
            </dd>
          </dl>
          {error && <div className="banner error">{error}</div>}
        </div>
      </div>
    </Modal>
  );
}

/** Moves a dine-in order to a free table. */
export function MoveTableModal({ order, onClose, onUpdated }: { order: RestaurantOrder; onClose: () => void; onUpdated: (o: RestaurantOrder) => void }) {
  const { sid } = useOutlet();
  const floor = useQuery({ queryKey: ["restaurant", "floor", sid], queryFn: () => api.restaurant.floor(sid) });
  const move = useMutation({
    mutationFn: (tableId: string) => api.restaurant.moveTable(sid, order.id, tableId),
    onSuccess: (o) => {
      onUpdated(o);
      onClose();
    },
  });
  const free = (floor.data ?? []).filter((t) => !t.order);
  return (
    <Modal title={`Move ${orderPlace(order)} to…`} onClose={onClose}>
      <ErrorBanner error={floor.error ?? move.error} />
      {floor.data && free.length === 0 && <p className="muted">No free tables.</p>}
      <div className="table-grid small">
        {free.map((t) => (
          <button key={t.table.id} className="table-tile free" disabled={move.isPending} onClick={() => move.mutate(t.table.id)}>
            <span className="table-name">{t.table.name}</span>
            <span className="muted small">
              {t.table.area} · {t.table.seats} seats
            </span>
          </button>
        ))}
      </div>
    </Modal>
  );
}
