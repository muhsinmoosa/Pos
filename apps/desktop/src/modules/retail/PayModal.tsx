import { hasCardTerminal, hasUpiQr, parseMoney, toMoneyInput, type PaymentInput, type PaymentIntent, type PaymentMethod, type Voucher } from "@pos/api-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { TakePayment } from "../../components/TakePayment";
import { api, errorMessage } from "../../lib/api";
import { dateTime, money } from "../../lib/format";
import { methodLabel } from "../../lib/receipt";
import { useSession } from "../../lib/session";
import { maxPointsPay, useCustomerPoints, useGrowth } from "./growth";

const BASE_METHODS: PaymentMethod[] = ["cash", "card", "upi", "other"];

/** Round cash suggestions: the next multiples of common notes above the amount due. */
function quickCash(due: number, currency: string): number[] {
  const unit = parseMoney("1", currency); // minor units per major unit
  const notes = [10, 20, 50, 100, 200, 500, 1000, 2000].map((n) => n * unit);
  const out = new Set<number>([due]);
  for (const n of notes) {
    const v = Math.ceil(due / n) * n;
    if (v > due) out.add(v);
    if (out.size >= 5) break;
  }
  return [...out].sort((a, b) => a - b);
}

export function PayModal({
  total,
  currency,
  onClose,
  onComplete,
  account,
  customer,
  refId,
  refNo,
  onQrClosed,
  title,
  completeLabel = "Complete sale",
}: {
  total: number;
  currency: string;
  onClose: () => void;
  /** The bill's customer when their credit left covers the total: offers "On account". */
  account?: { name: string; creditLeft: number } | null;
  /** The bill's customer: offers "Points" when loyalty is on and they have enough. */
  customer?: { id: string; name: string } | null;
  /** The sale's id (and number when known) for UPI QR / terminal payments. */
  refId?: string;
  refNo?: string;
  /** A UPI QR / terminal payment window closed (the till shows the cart on the customer display again). */
  onQrClosed?: () => void;
  title?: string;
  completeLabel?: string;
  /** Returns an error message, or null when the sale went through (or was queued). */
  onComplete: (payments: PaymentInput[]) => Promise<string | null>;
}) {
  const { business } = useSession();
  const bid = business?.id;
  const growth = useGrowth(bid);
  const loyalty = growth?.loyalty;
  const points = useCustomerPoints(bid, customer?.id, !!loyalty?.enabled);
  const [payments, setPayments] = useState<PaymentInput[]>([]);
  const paid = payments.reduce((s, p) => s + p.amount, 0);
  const due = Math.max(0, total - paid);
  // Points not yet put toward this bill.
  const pointsLeft = points == null || !loyalty ? 0 : points - payments.filter((p) => p.method === "points").reduce((s, p) => s + p.amount / loyalty.pointValue, 0);
  const pointsMax = loyalty ? maxPointsPay(pointsLeft, due, loyalty) : 0;
  const offerPoints = !!customer && !!loyalty?.enabled && points != null && maxPointsPay(points, total, loyalty) > 0;

  const METHODS: PaymentMethod[] = [
    ...BASE_METHODS,
    ...(offerPoints ? (["points"] as const) : []),
    "voucher",
    ...(account && account.creditLeft >= total ? (["account"] as const) : []),
  ];
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [amountText, setAmountText] = useState(toMoneyInput(total, currency));
  const [reference, setReference] = useState("");
  const [voucherCode, setVoucherCode] = useState("");
  const [voucher, setVoucher] = useState<Voucher | null>(null);
  const [voucherBusy, setVoucherBusy] = useState(false);
  const [taking, setTaking] = useState<{ method: "upi" | "card"; amount: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const amountRef = useRef<HTMLInputElement>(null);
  const usedIntents = useRef(new Set<string>());

  useEffect(() => {
    setAmountText(toMoneyInput(due, currency));
  }, [payments.length]);

  const amount = amountText.trim() ? parseMoney(amountText, currency) : 0;
  const amountValid = Number.isFinite(amount) && amount >= 0;
  const afterThis = paid + (amountValid ? amount : 0);
  const change = Math.max(0, afterThis - total);
  const quick = useMemo(() => quickCash(due, currency), [due, currency]);
  const voucherLeft = voucher ? voucher.balance - payments.filter((p) => p.voucherCode === voucher.code).reduce((s, p) => s + p.amount, 0) : 0;
  const voucherProblem = voucher
    ? voucher.voided
      ? "This voucher was voided."
      : voucher.expiresAt && Date.parse(voucher.expiresAt) < Date.now()
        ? "This voucher has expired."
        : voucherLeft <= 0
          ? "Nothing left on this voucher."
          : null
    : null;

  const choose = (m: PaymentMethod) => {
    setMethod(m);
    setError(null);
    if (m === "points") setAmountText(toMoneyInput(pointsMax, currency));
    else if (m === "voucher") setAmountText(voucher && !voucherProblem ? toMoneyInput(Math.min(voucherLeft, due), currency) : "");
    else if (m !== "cash") setAmountText(toMoneyInput(due, currency));
    amountRef.current?.focus();
  };

  const lookUpVoucher = async () => {
    const code = voucherCode.trim();
    if (!code || !bid) return;
    setVoucherBusy(true);
    setError(null);
    try {
      const v = await api.voucher(bid, code);
      setVoucher(v);
      const left = v.balance - payments.filter((p) => p.voucherCode === v.code).reduce((s, p) => s + p.amount, 0);
      setAmountText(toMoneyInput(Math.max(0, Math.min(left, due)), currency));
    } catch (e) {
      setVoucher(null);
      setError(errorMessage(e));
    } finally {
      setVoucherBusy(false);
    }
  };

  /** Validates the amount being entered; returns the payment or an error. */
  const current = (): PaymentInput | string | null => {
    if (!amountValid) return "Enter a valid amount";
    if (amount === 0) return null;
    if (method !== "cash" && amount > due) return `${methodLabel[method]} can't be more than the amount due (${money(due, currency)}).`;
    if (method === "points" && loyalty) {
      if (amount % loyalty.pointValue !== 0) return `Points pay in whole points of ${money(loyalty.pointValue, currency)}.`;
      const n = amount / loyalty.pointValue;
      if (n > pointsLeft) return `${customer?.name ?? "The customer"} has ${pointsLeft} points (${money(pointsLeft * loyalty.pointValue, currency)}).`;
      if (n < loyalty.minRedeem) return `Use at least ${loyalty.minRedeem} points.`;
      return { method, amount };
    }
    if (method === "voucher") {
      if (!voucher || voucher.code.toLowerCase() !== voucherCode.trim().toLowerCase()) return "Look up the voucher code first.";
      if (voucherProblem) return voucherProblem;
      if (amount > voucherLeft) return `Only ${money(voucherLeft, currency)} left on this voucher.`;
      return { method, amount, voucherCode: voucher.code };
    }
    return { method, amount, ...(reference.trim() ? { reference: reference.trim() } : {}) };
  };

  const resetEntry = () => {
    setReference("");
    setMethod("cash");
    amountRef.current?.focus();
  };

  const addSplit = () => {
    const p = current();
    if (typeof p === "string") return setError(p);
    if (!p) return;
    setError(null);
    setPayments((ps) => [...ps, p]);
    resetEntry();
  };

  const finish = async (all: PaymentInput[]) => {
    setBusy(true);
    setError(null);
    const err = await onComplete(mergeSameMethod(all));
    setBusy(false);
    if (err) setError(err);
  };

  const complete = async () => {
    const p = current();
    if (typeof p === "string") return setError(p);
    const all = p ? [...payments, p] : payments;
    const sum = all.reduce((s, x) => s + x.amount, 0);
    if (sum < total) return setError(`Still due: ${money(total - sum, currency)}. Add another payment.`);
    if (all.filter((x) => x.method === "cash").length === 0 && sum > total) return setError("Only cash can be more than the amount due.");
    await finish(all);
  };

  /** A UPI QR / terminal payment went through: it becomes a payment line; a fully paid bill completes. */
  const onPaid = useCallback(
    (intent: PaymentIntent) => {
      if (usedIntents.current.has(intent.id)) return;
      usedIntents.current.add(intent.id);
      setTaking(null);
      onQrClosed?.();
      const p: PaymentInput = { method: intent.method, amount: intent.amount, intentId: intent.id, ...(intent.providerRef ? { reference: intent.providerRef } : {}) };
      const all = [...payments, p];
      setPayments(all);
      resetEntry();
      if (all.reduce((s, x) => s + x.amount, 0) >= total) void finish(all);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [payments, total, onQrClosed],
  );

  const takeOnDevice = () => {
    if (method !== "upi" && method !== "card") return;
    if (!amountValid || amount <= 0) return setError("Enter the amount");
    if (amount > due) return setError(`Can't be more than the amount due (${money(due, currency)}).`);
    setError(null);
    setTaking({ method, amount });
  };
  const deviceLabel =
    method === "upi" && hasUpiQr(growth?.payments) ? "Show UPI QR" : method === "card" && hasCardTerminal(growth?.payments) ? "Send to card terminal" : null;

  const onKey = (e: React.KeyboardEvent) => {
    if (taking) return;
    if (e.key === "Enter") {
      if ((e.target as HTMLElement).dataset.enter === "voucher") return;
      e.preventDefault();
      void complete();
    } else if (e.altKey && /^[1-9]$/.test(e.key) && METHODS[Number(e.key) - 1]) {
      e.preventDefault();
      choose(METHODS[Number(e.key) - 1]);
    }
  };

  return (
    <Modal
      title={`${title ?? "Payment"} — ${money(total, currency)}`}
      onClose={() => !busy && !taking && onClose()}
      wide
      footer={
        <>
          <button onClick={addSplit} disabled={busy || due === 0}>
            Add split payment
          </button>
          <button className="primary xl" onClick={() => void complete()} disabled={busy}>
            {busy ? "Saving…" : `${completeLabel} (Enter)`}
          </button>
        </>
      }
    >
      <div className="pay" onKeyDown={onKey}>
        <div className="pay-methods">
          {METHODS.map((m, i) => (
            <button key={m} className={`method-btn${m === method ? " active" : ""}`} onClick={() => choose(m)}>
              {methodLabel[m]}
              <kbd>Alt+{i + 1}</kbd>
            </button>
          ))}
        </div>
        <div className="pay-main">
          {method === "voucher" && (
            <div className="row">
              <label className="field" style={{ flex: 1 }}>
                <span>Voucher / store credit code</span>
                <input
                  data-enter="voucher"
                  value={voucherCode}
                  onChange={(e) => setVoucherCode(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), void lookUpVoucher())}
                  placeholder="Scan or type the code"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <button disabled={!voucherCode.trim() || voucherBusy || !bid} onClick={() => void lookUpVoucher()}>
                {voucherBusy ? "Looking up…" : "Look up"}
              </button>
            </div>
          )}
          {method === "voucher" && voucher && (
            <p className={`small ${voucherProblem ? "error-text" : "muted"}`}>
              {voucher.kind === "gift" ? "Gift voucher" : "Store credit"} {voucher.code}: {money(voucherLeft, currency)} left
              {voucher.customerName ? ` · ${voucher.customerName}` : ""}
              {voucher.expiresAt ? ` · valid until ${dateTime(voucher.expiresAt)}` : ""}
              {voucherProblem ? ` — ${voucherProblem}` : ""}
            </p>
          )}
          <label className="field">
            <span>{method === "cash" ? "Cash tendered" : `${methodLabel[method]} amount`}</span>
            <input
              ref={amountRef}
              className="xl-input"
              inputMode="decimal"
              value={amountText}
              onChange={(e) => setAmountText(e.target.value)}
              onFocus={(e) => e.target.select()}
              autoFocus={method !== "voucher"}
            />
          </label>
          {method === "account" && account && (
            <p className="muted small">
              Goes on {account.name}'s account (credit left {money(account.creditLeft, currency)}).
            </p>
          )}
          {method === "points" && loyalty && (
            <p className="muted small">
              {customer?.name} has {pointsLeft} points, worth {money(pointsLeft * loyalty.pointValue, currency)} (a point is{" "}
              {money(loyalty.pointValue, currency)}; at least {loyalty.minRedeem} at a time).
            </p>
          )}
          {method === "cash" ? (
            <div className="quick-cash">
              {quick.map((v) => (
                <button key={v} className="pad-btn" onClick={() => setAmountText(toMoneyInput(v, currency))}>
                  {money(v, currency)}
                </button>
              ))}
            </div>
          ) : method === "points" || method === "voucher" ? null : (
            <>
              {deviceLabel && (
                <div className="row">
                  <button className="primary" disabled={busy} onClick={takeOnDevice}>
                    {deviceLabel}
                  </button>
                  <span className="muted small">or take it on your own machine and enter the reference below</span>
                </div>
              )}
              <label className="field">
                <span>Reference (optional)</span>
                <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Txn / approval no." />
              </label>
            </>
          )}
          {payments.length > 0 && (
            <table className="table compact">
              <tbody>
                {payments.map((p, i) => (
                  <tr key={i}>
                    <td>{methodLabel[p.method]}</td>
                    <td className="muted">{p.voucherCode ?? p.reference}</td>
                    <td className="num">{money(p.amount, currency)}</td>
                    <td>
                      {/* A QR / terminal payment already took the money: it can't be dropped here. */}
                      {!p.intentId && (
                        <button className="icon-btn" onClick={() => setPayments((ps) => ps.filter((_, j) => j !== i))}>
                          ×
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <dl className="totals big">
            <dt>Total</dt>
            <dd>{money(total, currency)}</dd>
            <dt>Paid</dt>
            <dd>{money(afterThis, currency)}</dd>
            <dt>{afterThis >= total ? "Change" : "Still due"}</dt>
            <dd className={afterThis >= total ? "ok-text" : "error-text"}>
              {money(afterThis >= total ? change : total - afterThis, currency)}
            </dd>
          </dl>
          {error && <div className="banner error">{error}</div>}
        </div>
      </div>
      {taking && (
        <TakePayment
          method={taking.method}
          amount={taking.amount}
          refModule="retail"
          refId={refId}
          refNo={refNo}
          onPaid={onPaid}
          onClose={() => {
            setTaking(null);
            onQrClosed?.();
          }}
        />
      )}
    </Modal>
  );
}

/** One entry per method+reference (+voucher) keeps the receipt tidy; QR / terminal payments stay one per intent. */
function mergeSameMethod(ps: PaymentInput[]): PaymentInput[] {
  const out: PaymentInput[] = [];
  for (const p of ps) {
    const same =
      !p.intentId &&
      out.find((o) => !o.intentId && o.method === p.method && (o.reference ?? "") === (p.reference ?? "") && (o.voucherCode ?? "") === (p.voucherCode ?? ""));
    if (same) same.amount += p.amount;
    else out.push({ ...p });
  }
  return out;
}
