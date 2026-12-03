import { ApiError, hasCardTerminal, hasUpiQr, parseMoney, toMoneyInput, type PaymentMethod, type RestaurantOrder } from "@pos/api-client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { QrCode } from "../../components/QrCode";
import { TakePayment } from "../../components/TakePayment";
import { api, errorMessage, uuid } from "../../lib/api";
import { ApprovalCancelled, useApproval } from "../../lib/approval";
import { dateTime, pct, qty } from "../../lib/format";
import { showOnCustomerDisplay } from "../../lib/hardware/display";
import { orderPlace, payLabel, pctToBps, typeLabel, useOutlet } from "./common";
import { billLines, printBill, sellerLines } from "./print";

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

/**
 * On-screen bill: the seller's header as printed (legal name, address, tax ID, food licence), lines with options,
 * discount, charges, tax by component, round-off, totals and payments (server numbers).
 */
export function BillView({ order: o, onRemoveService }: { order: RestaurantOrder; onRemoveService?: () => void }) {
  const { m, store, pricesIncludeTax } = useOutlet();
  const inv = useQuery({
    queryKey: ["restaurant", "invoice", o.id, o.status, o.paid],
    queryFn: () => api.restaurant.invoice(o.storeId, o.id),
    staleTime: 10_000,
  });
  const e = inv.data?.eInvoice;
  const label = inv.data?.seller.taxIdLabel || "Tax ID";
  const seller = inv.data && store ? sellerLines(inv.data.seller, store) : [];
  return (
    <div className="receipt" data-testid="bill-view">
      <div className="receipt-head">
        <strong>{store?.name}</strong>
        {seller.map((l) => (
          <div key={l} className="muted small" data-testid="bill-seller">
            {l}
          </div>
        ))}
        <div>
          {o.invoiceNo ? `${o.invoiceNo} · ` : ""}
          {o.orderNo} · {typeLabel[o.type]} · {orderPlace(o)}
          {o.covers ? ` · ${o.covers} pax` : ""}
        </div>
        {o.customer.taxId && (
          <div className="small">
            {o.customer.name} · {label} {o.customer.taxId}
            {o.interRegion && ` · place of supply ${o.placeOfSupply}`}
          </div>
        )}
        <div className="muted">{dateTime(o.billedAt ?? o.createdAt, store?.timezone)}</div>
      </div>
      <table className="receipt-lines">
        <tbody>
          {billLines(o).map((l, i) => (
            <tr key={i}>
              <td>
                {l.name}
                {l.detail && <div className="muted small">{l.detail}</div>}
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
        {o.charges.map((c) => (
          <Fragment key={c.kind}>
            <dt>
              {c.kind === "service" ? `Service charge ${pct(c.rateBps)}` : c.name}
              {c.kind === "service" && onRemoveService && (
                <button className="link small" onClick={onRemoveService}>
                  remove
                </button>
              )}
            </dt>
            <dd>{m(c.taxable)}</dd>
          </Fragment>
        ))}
        {o.taxSummary
          .filter((c) => c.amount)
          .map((c) => (
            <Fragment key={c.name + c.rateBps}>
              <dt className="small">
                {c.name} {pct(c.rateBps)}
              </dt>
              <dd className="small">{m(c.amount)}</dd>
            </Fragment>
          ))}
        <dt>Tax{pricesIncludeTax ? " (incl.)" : ""}</dt>
        <dd>{m(o.tax)}</dd>
        {o.roundOff !== 0 && (
          <>
            <dt className="small">Round off</dt>
            <dd className="small">{m(o.roundOff)}</dd>
          </>
        )}
        <dt className="grand">Total</dt>
        <dd className="grand">{m(o.total)}</dd>
        {o.payments.map((p) => (
          <Fragment key={p.id}>
            <dt>
              {payLabel[p.method] ?? p.method}
              {p.reference && <span className="muted small"> {p.reference}</span>}
            </dt>
            <dd>{m(p.amount)}</dd>
          </Fragment>
        ))}
        {o.change > 0 && (
          <>
            <dt>Change</dt>
            <dd>{m(o.change)}</dd>
          </>
        )}
        {o.tips > 0 && (
          <>
            <dt className="small">Tips (not in the bill)</dt>
            <dd className="small">{m(o.tips)}</dd>
          </>
        )}
        {o.status === "billed" && o.paid > 0 && (
          <>
            <dt className="strong">Balance</dt>
            <dd className="strong">{m(o.balance)}</dd>
          </>
        )}
      </dl>
      {o.pointsEarned > 0 && <p className="ok-text small">{o.customer.name || "The customer"} earned {o.pointsEarned} points.</p>}
      {e && (
        <div className="row small" style={{ gap: 12, alignItems: "center" }}>
          {e.status === "generated" && e.signedQr && <QrCode text={e.signedQr} size={96} label="E-invoice QR" />}
          <div>
            E-invoice {e.status}
            {e.irn && <div className="mono muted">IRN {e.irn}</div>}
            {e.ackNo && <div className="muted">Ack {e.ackNo}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

export function PrintBillButton({
  order,
  className,
  label = "Print bill",
  cash,
}: {
  order: RestaurantOrder;
  className?: string;
  label?: string;
  cash?: boolean;
}) {
  const { store } = useOutlet();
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
            await printBill(order, store, { cash });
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

/** Shows the bill (or a message) on the customer display. */
export function showBillOnDisplay(o: RestaurantOrder, storeName: string, currency: string, message?: string, qr?: string) {
  showOnCustomerDisplay({
    storeName,
    currency,
    lines: billLines(o).map((l) => ({ name: l.name, qty: qty(l.quantity), total: l.amount })),
    total: o.status === "billed" ? o.balance : o.total,
    message,
    qr,
  });
}

/**
 * Bill: optional discount % (billing counter; above the outlet's threshold a manager or a manager's PIN), then the
 * bill is printed. On a billed order it can be printed again or the discount changed (billing again).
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
  const { sid, store, currency, perm } = useOutlet();
  const approve = useApproval();
  const [discText, setDiscText] = useState(order.discountBps ? String(order.discountBps / 100) : "");
  const bps = discText.trim() ? pctToBps(discText) : 0;
  const valid = Number.isFinite(bps);
  const needsBill = order.status === "open" || bps !== order.discountBps;
  const bill = useMutation({
    mutationFn: () =>
      approve((pin) => api.restaurant.bill(sid, order.id, bps, pin), bps ? `${pct(bps)} off ${order.orderNo}` : `Bill ${order.orderNo}`),
    onSuccess: (o) => {
      onUpdated(o);
      if (store) {
        showBillOnDisplay(o, store.name, currency, "Your bill");
        printBill(o, store).catch(() => undefined);
      }
    },
  });
  const service = useMutation({
    mutationFn: () => api.restaurant.setServiceCharge(sid, order.id, 0),
    onSuccess: onUpdated,
  });
  return (
    <Modal
      title={order.status === "open" ? "Bill" : `Bill ${order.invoiceNo || order.orderNo}`}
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
          <p className="muted small">Big discounts need a manager's PIN.</p>
          {needsBill && order.status === "billed" && <p className="warn-text small">The new discount applies when you bill again.</p>}
          <ErrorBanner error={bill.error instanceof ApprovalCancelled ? null : (bill.error ?? service.error)} />
        </div>
        <BillView order={order} onRemoveService={perm.settle && order.paid === 0 ? () => service.mutate() : undefined} />
      </div>
    </Modal>
  );
}

const METHODS: PaymentMethod[] = ["cash", "card", "upi", "account", "points", "voucher", "other"];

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

/** The payment error the till shows: a missing shift says what to do. */
export function payError(e: unknown): string {
  if (e instanceof ApiError && e.status === 409 && e.body.field === "shift") return "Open a shift first (Shifts), then take the payment.";
  return errorMessage(e);
}

/**
 * Payments on a billed order. Each payment is saved at once (split payments add up on the server); only cash can be
 * more than what is due (change). "On account" needs the order's customer, "Points" too (when loyalty is on);
 * vouchers take their code. UPI QR and the card terminal go through TakePayment. A tip is on top. Paid in full
 * closes the order, frees the table, prints the bill and opens the drawer for cash.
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
  const { sid, bid, m, currency, store } = useOutlet();
  const growth = useQuery({ queryKey: ["growth", bid], queryFn: () => api.growthSettings(bid), enabled: !!bid, staleTime: 60_000, retry: false });
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [amountText, setAmountText] = useState(toMoneyInput(order.balance, currency));
  const [tipText, setTipText] = useState("");
  const [reference, setReference] = useState("");
  const [voucherCode, setVoucherCode] = useState("");
  const [taking, setTaking] = useState<"upi" | "card" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const payId = useRef(uuid());
  const lastCash = useRef(false);
  const due = order.balance;
  const amount = amountText.trim() ? parseMoney(amountText, currency) : NaN;
  const tip = tipText.trim() ? parseMoney(tipText, currency) : 0;
  const quick = useMemo(() => quickCash(due, currency), [due, currency]);
  const g = growth.data;
  const methods = METHODS.filter((x) => {
    if (x === "account" || x === "points") return !!order.customerId && (x === "account" || !!g?.loyalty.enabled);
    return true;
  });
  const done = (o: RestaurantOrder) => {
    onUpdated(o);
    payId.current = uuid();
    setReference("");
    setVoucherCode("");
    setTipText("");
    setMethod("cash");
    setAmountText(toMoneyInput(o.balance, currency));
    amountRef.current?.focus();
    if (store && o.status === "paid") {
      showBillOnDisplay(o, store.name, currency, "Thank you!");
      printBill(o, store, { cash: lastCash.current }).catch(() => undefined);
    }
  };
  const pay = useMutation({
    mutationFn: (p: { method: PaymentMethod; amount: number; intentId?: string }) => {
      lastCash.current = p.method === "cash";
      return api.restaurant.pay(sid, order.id, {
        id: payId.current,
        method: p.method,
        amount: p.amount,
        tip: tip > 0 && !p.intentId && ["cash", "card", "upi", "other"].includes(p.method) ? tip : undefined,
        reference: reference.trim() || undefined,
        voucherCode: p.method === "voucher" ? voucherCode.trim() : undefined,
        intentId: p.intentId,
      });
    },
    onSuccess: done,
    onError: (e) => setError(payError(e)),
  });
  const receipt = useMutation({
    mutationFn: (phone?: string) =>
      api.sendReceipt(sid, {
        customerId: order.customerId ?? undefined,
        phone,
        refModule: "restaurant",
        refId: order.id,
        refNo: order.invoiceNo || order.orderNo,
        total: order.total,
        requested: true,
      }),
    onSuccess: (r) => setSent(r.status === "sent" ? "Bill sent." : `Not sent: ${r.error || r.status}`),
    onError: (e) => setSent(errorMessage(e)),
  });
  const submit = () => {
    if (pay.isPending) return;
    if (!Number.isFinite(amount) || amount <= 0) return setError("Enter an amount.");
    if (method !== "cash" && amount > due) return setError(`${payLabel[method]} can't be more than the amount due (${m(due)}).`);
    if (!Number.isFinite(tip) || tip < 0) return setError("Enter a valid tip.");
    if (method === "voucher" && !voucherCode.trim()) return setError("Enter the voucher code.");
    setError(null);
    pay.mutate({ method, amount });
  };
  const paid = order.status === "paid";

  if (paid)
    return (
      <Modal
        title={`Paid — ${order.invoiceNo || order.orderNo}`}
        onClose={onDone}
        footer={
          <>
            <PrintBillButton order={order} />
            <button
              disabled={receipt.isPending}
              onClick={() => {
                if (order.customerId) return receipt.mutate(undefined);
                const phone = window.prompt("Send the bill to which phone number?");
                if (phone?.trim()) receipt.mutate(phone.trim());
              }}
            >
              Send bill
            </button>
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
        {sent && <div className="banner">{sent}</div>}
        <BillView order={order} />
      </Modal>
    );

  const terminalFor = method === "upi" && hasUpiQr(g?.payments) ? "upi" : method === "card" && hasCardTerminal(g?.payments, sid) ? "card" : null;
  return (
    <Modal
      title={`Payment — ${m(due)} due`}
      onClose={() => !pay.isPending && onClose()}
      wide
      footer={
        <>
          {terminalFor && (
            <button className="lg" onClick={() => setTaking(terminalFor)} disabled={pay.isPending || !Number.isFinite(amount) || amount <= 0 || amount > due}>
              {terminalFor === "upi" ? "UPI QR" : "Card terminal"}
            </button>
          )}
          <button className="primary xl" onClick={submit} disabled={pay.isPending} data-testid="pay-submit">
            {pay.isPending ? "Saving…" : Number.isFinite(amount) && amount < due ? "Add payment (Enter)" : "Complete (Enter)"}
          </button>
        </>
      }
    >
      <div
        className="pay"
        onKeyDown={(e) => {
          if (e.key === "Enter" && !taking) {
            e.preventDefault();
            submit();
          } else if (e.altKey && /^[1-9]$/.test(e.key) && methods[Number(e.key) - 1]) {
            e.preventDefault();
            setMethod(methods[Number(e.key) - 1]);
          }
        }}
      >
        <div className="pay-methods">
          {methods.map((x, i) => (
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
          {method === "cash" && (
            <div className="quick-cash">
              {quick.map((v) => (
                <button key={v} className="pad-btn" onClick={() => setAmountText(toMoneyInput(v, currency))}>
                  {m(v)}
                </button>
              ))}
            </div>
          )}
          {method === "voucher" && (
            <label className="field">
              <span>Voucher code</span>
              <input value={voucherCode} onChange={(e) => setVoucherCode(e.target.value.toUpperCase())} name="voucherCode" />
            </label>
          )}
          {method === "points" && g && (
            <p className="muted small">
              1 point = {m(g.loyalty.pointValue)}; at least {g.loyalty.minRedeem} points at a time.
            </p>
          )}
          {method === "account" && <p className="muted small">Goes on {order.customer.name}'s account (within their credit limit).</p>}
          {["card", "upi", "other"].includes(method) && (
            <label className="field">
              <span>Reference (optional)</span>
              <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Txn / approval no." />
            </label>
          )}
          {["cash", "card", "upi", "other"].includes(method) && (
            <label className="field">
              <span>Tip (optional, on top of the bill)</span>
              <input inputMode="decimal" value={tipText} onChange={(e) => setTipText(e.target.value)} name="tip" />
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
      {taking && (
        <TakePayment
          method={taking}
          amount={amount}
          refModule="restaurant"
          refId={order.id}
          refNo={order.invoiceNo || order.orderNo}
          onPaid={(intent) => {
            setTaking(null);
            pay.mutate({ method: taking, amount: intent.amount, intentId: intent.id });
          }}
          onClose={() => setTaking(null)}
        />
      )}
    </Modal>
  );
}

/** Splits a running order into checks: equally, by seat, or by picking items for a new check. */
export function SplitModal({
  order,
  onClose,
  onSplit,
}: {
  order: RestaurantOrder;
  onClose: () => void;
  onSplit: (orders: RestaurantOrder[]) => void;
}) {
  const { sid, m } = useOutlet();
  const [mode, setMode] = useState<"equal" | "seat" | "items">("equal");
  const [parts, setParts] = useState(2);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const live = order.lines.filter((l) => !l.voided);
  const split = useMutation({
    mutationFn: () =>
      api.restaurant.split(
        sid,
        order.id,
        mode === "equal" ? { mode, parts } : mode === "seat" ? { mode } : { mode, checks: [[...picked]] },
      ),
    onSuccess: onSplit,
  });
  return (
    <Modal
      title={`Split ${order.orderNo}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={split.isPending || (mode === "items" && (picked.size === 0 || picked.size === live.length))} onClick={() => split.mutate()}>
            Split
          </button>
        </>
      }
    >
      <div className="seg">
        {(["equal", "seat", "items"] as const).map((x) => (
          <button key={x} className={mode === x ? "active" : ""} onClick={() => setMode(x)}>
            {x === "equal" ? "Equally" : x === "seat" ? "By seat" : "By items"}
          </button>
        ))}
      </div>
      {mode === "equal" && (
        <label className="field">
          <span>Into how many checks (each pays {m(Math.round(order.total / Math.max(parts, 1)))} or so)</span>
          <input type="number" min={2} max={20} value={parts} onChange={(e) => setParts(Math.max(2, Math.min(20, Number(e.target.value) || 2)))} />
        </label>
      )}
      {mode === "seat" && <p className="muted">Each seat's items become a check; shared items (no seat) stay on this one.</p>}
      {mode === "items" && (
        <div>
          <p className="muted">Pick the items for the new check.</p>
          {live.map((l) => (
            <label key={l.id} className="check">
              <input
                type="checkbox"
                checked={picked.has(l.id)}
                onChange={(e) => {
                  const next = new Set(picked);
                  if (e.target.checked) next.add(l.id);
                  else next.delete(l.id);
                  setPicked(next);
                }}
              />
              {qty(l.quantity)} × {l.name} <span className="muted">{m(l.amount)}</span>
            </label>
          ))}
        </div>
      )}
      <ErrorBanner error={split.error} />
    </Modal>
  );
}

/** Merges another open order (another table) into this one. */
export function MergeModal({ order, onClose, onUpdated }: { order: RestaurantOrder; onClose: () => void; onUpdated: (o: RestaurantOrder) => void }) {
  const { sid, m } = useOutlet();
  const running = useQuery({ queryKey: ["restaurant", "orders", sid, "open"], queryFn: () => api.restaurant.orders(sid, { status: "open", limit: 100 }) });
  const merge = useMutation({
    mutationFn: (other: string) => api.restaurant.merge(sid, order.id, other),
    onSuccess: (o) => {
      onUpdated(o);
      onClose();
    },
  });
  const others = (running.data?.items ?? []).filter((x) => x.id !== order.id && x.type !== "online");
  return (
    <Modal title={`Merge into ${orderPlace(order)}`} onClose={onClose}>
      <ErrorBanner error={running.error ?? merge.error} />
      {running.data && others.length === 0 && <p className="muted">No other open orders.</p>}
      <div className="table-grid small">
        {others.map((x) => (
          <button key={x.id} className="table-tile" disabled={merge.isPending} onClick={() => merge.mutate(x.id)}>
            <span className="table-name">{orderPlace(x)}</span>
            <span className="muted small">
              #{x.number} · {m(x.total)}
            </span>
          </button>
        ))}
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
