import { parseMoney, toMoneyInput, type PaymentInput, type PaymentMethod } from "@pos/api-client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { money } from "../../lib/format";
import { methodLabel } from "../../lib/receipt";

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
  title,
  completeLabel = "Complete sale",
}: {
  total: number;
  currency: string;
  onClose: () => void;
  /** The bill's customer when their credit left covers the total: offers "On account". */
  account?: { name: string; creditLeft: number } | null;
  title?: string;
  completeLabel?: string;
  /** Returns an error message, or null when the sale went through (or was queued). */
  onComplete: (payments: PaymentInput[]) => Promise<string | null>;
}) {
  const METHODS: PaymentMethod[] = account && account.creditLeft >= total ? [...BASE_METHODS, "account"] : BASE_METHODS;
  const [payments, setPayments] = useState<PaymentInput[]>([]);
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const paid = payments.reduce((s, p) => s + p.amount, 0);
  const due = Math.max(0, total - paid);
  const [amountText, setAmountText] = useState(toMoneyInput(total, currency));
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const amountRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setAmountText(toMoneyInput(due, currency));
  }, [payments.length]);

  const amount = amountText.trim() ? parseMoney(amountText, currency) : 0;
  const amountValid = Number.isFinite(amount) && amount >= 0;
  const afterThis = paid + (amountValid ? amount : 0);
  const change = Math.max(0, afterThis - total);
  const quick = useMemo(() => quickCash(due, currency), [due, currency]);

  /** Validates the amount being entered; returns the payment or an error. */
  const current = (): PaymentInput | string | null => {
    if (!amountValid) return "Enter a valid amount";
    if (amount === 0) return null;
    if (method !== "cash" && amount > due) return `${methodLabel[method]} can't be more than the amount due (${money(due, currency)}).`;
    return { method, amount, ...(reference.trim() ? { reference: reference.trim() } : {}) };
  };

  const addSplit = () => {
    const p = current();
    if (typeof p === "string") return setError(p);
    if (!p) return;
    setError(null);
    setPayments((ps) => [...ps, p]);
    setReference("");
    setMethod("cash");
    amountRef.current?.focus();
  };

  const complete = async () => {
    const p = current();
    if (typeof p === "string") return setError(p);
    const all = p ? [...payments, p] : payments;
    const sum = all.reduce((s, x) => s + x.amount, 0);
    if (sum < total) return setError(`Still due: ${money(total - sum, currency)}. Add another payment.`);
    if (all.filter((x) => x.method === "cash").length === 0 && sum > total) return setError("Only cash can be more than the amount due.");
    setBusy(true);
    setError(null);
    const err = await onComplete(mergeSameMethod(all));
    setBusy(false);
    if (err) setError(err);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void complete();
    } else if (e.altKey && /^[1-5]$/.test(e.key) && METHODS[Number(e.key) - 1]) {
      e.preventDefault();
      setMethod(METHODS[Number(e.key) - 1]);
    }
  };

  return (
    <Modal
      title={`${title ?? "Payment"} — ${money(total, currency)}`}
      onClose={() => !busy && onClose()}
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
            <button
              key={m}
              className={`method-btn${m === method ? " active" : ""}`}
              onClick={() => {
                setMethod(m);
                if (m !== "cash") setAmountText(toMoneyInput(due, currency));
                amountRef.current?.focus();
              }}
            >
              {methodLabel[m]}
              <kbd>Alt+{i + 1}</kbd>
            </button>
          ))}
        </div>
        <div className="pay-main">
          <label className="field">
            <span>{method === "cash" ? "Cash tendered" : `${methodLabel[method]} amount`}</span>
            <input
              ref={amountRef}
              className="xl-input"
              inputMode="decimal"
              value={amountText}
              onChange={(e) => setAmountText(e.target.value)}
              onFocus={(e) => e.target.select()}
              autoFocus
            />
          </label>
          {method === "account" && account && (
            <p className="muted small">
              Goes on {account.name}'s account (credit left {money(account.creditLeft, currency)}).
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
          ) : (
            <label className="field">
              <span>Reference (optional)</span>
              <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Txn / approval no." />
            </label>
          )}
          {payments.length > 0 && (
            <table className="table compact">
              <tbody>
                {payments.map((p, i) => (
                  <tr key={i}>
                    <td>{methodLabel[p.method]}</td>
                    <td className="muted">{p.reference}</td>
                    <td className="num">{money(p.amount, currency)}</td>
                    <td>
                      <button className="icon-btn" onClick={() => setPayments((ps) => ps.filter((_, j) => j !== i))}>
                        ×
                      </button>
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
    </Modal>
  );
}

/** One entry per method+reference keeps the receipt tidy. */
function mergeSameMethod(ps: PaymentInput[]): PaymentInput[] {
  const out: PaymentInput[] = [];
  for (const p of ps) {
    const same = out.find((o) => o.method === p.method && (o.reference ?? "") === (p.reference ?? ""));
    if (same) same.amount += p.amount;
    else out.push({ ...p });
  }
  return out;
}
