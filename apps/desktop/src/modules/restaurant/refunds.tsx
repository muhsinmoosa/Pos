import { parseMoney, toMoneyInput, type RefundMethod, type RestaurantOrder, type RestaurantRefund } from "@pos/api-client";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api, errorMessage, uuid } from "../../lib/api";
import { ApprovalCancelled, useApproval } from "../../lib/approval";
import { dateTime, qty } from "../../lib/format";
import { payLabel, useOutlet } from "./common";
import { lineDetail, printCreditNote } from "./print";

const REASONS = ["Food quality", "Wrong item", "Late", "Billing mistake", "Complaint"];

/**
 * Refund a paid bill as a credit note: portions of lines (their service/packaging charges follow) or an amount over
 * the whole bill, with a reason. A manager approves (or gives a PIN); the money goes back by the chosen method:
 * cash/card/UPI/other, off the customer's account, back to points or the voucher the bill was paid with, or as new
 * store credit. Nothing goes back to stock. The credit note prints when it is made.
 */
export function RefundModal({ order: o, onClose, onDone }: { order: RestaurantOrder; onClose: () => void; onDone: (r: RestaurantRefund) => void }) {
  const { sid, store, m, currency } = useOutlet();
  const approve = useApproval();
  const refundId = useRef(uuid());
  const [mode, setMode] = useState<"lines" | "amount">("lines");
  const [qtys, setQtys] = useState<Record<string, string>>({});
  const left = o.total - o.refunded;
  const [amountText, setAmountText] = useState(toMoneyInput(left, currency));
  const paidWith = new Set(o.payments.map((p) => p.method));
  const methods: (RefundMethod | "credit")[] = ["cash", "card", "upi", "other"];
  if (o.customerId) methods.push("account");
  if (paidWith.has("points")) methods.push("points");
  if (paidWith.has("voucher")) methods.push("voucher");
  methods.push("credit");
  const [method, setMethod] = useState<RefundMethod | "credit">(paidWith.has("card") ? "card" : paidWith.has("upi") ? "upi" : "cash");
  const [reason, setReason] = useState("");
  const lines = o.lines.filter((l) => !l.voided && l.quantity > l.refundedQuantity);
  const chosen = lines
    .map((l) => ({ lineId: l.id, quantity: Number(qtys[l.id] || 0) }))
    .filter((l) => l.quantity > 0);
  const badQty = lines.some((l) => {
    const v = Number(qtys[l.id] || 0);
    return !Number.isFinite(v) || v < 0 || v > l.quantity - l.refundedQuantity;
  });
  const amount = amountText.trim() ? parseMoney(amountText, currency) : NaN;
  const valid =
    reason.trim().length > 0 &&
    (mode === "lines" ? chosen.length > 0 && !badQty : Number.isFinite(amount) && amount > 0 && amount <= left);
  const refund = useMutation({
    mutationFn: () =>
      approve(
        (pin) =>
          api.restaurant.refund(sid, o.id, {
            id: refundId.current,
            lines: mode === "lines" ? chosen : undefined,
            amount: mode === "amount" ? amount : undefined,
            method: method === "credit" ? "voucher" : method,
            storeCredit: method === "credit" || undefined,
            reason: reason.trim(),
            approvalPin: pin,
          }),
        `Refund ${o.invoiceNo || o.orderNo}`,
      ),
    onSuccess: (r) => {
      refundId.current = uuid();
      if (store) printCreditNote(sid, r.id, store).catch(() => undefined);
      onDone(r);
    },
  });
  return (
    <Modal
      title={`Refund ${o.invoiceNo || o.orderNo}`}
      onClose={onClose}
      wide
      footer={
        <>
          <button onClick={onClose}>Back</button>
          <button className="danger" disabled={!valid || refund.isPending} onClick={() => refund.mutate()} data-testid="refund-confirm">
            {refund.isPending ? "Refunding…" : "Refund & print credit note"}
          </button>
        </>
      }
    >
      <p className="muted small">
        Paid {m(o.total)}
        {o.refunded > 0 && ` · refunded ${m(o.refunded)} · ${m(left)} left`}. Food isn't returned to stock. A manager approves.
      </p>
      <div className="seg">
        <button className={mode === "lines" ? "active" : ""} onClick={() => setMode("lines")}>
          By item
        </button>
        <button className={mode === "amount" ? "active" : ""} onClick={() => setMode("amount")}>
          An amount
        </button>
      </div>
      {mode === "lines" ? (
        <table className="table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="num">Sold</th>
              <th className="num">Refunded</th>
              <th className="num">Refund now</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id}>
                <td>
                  {l.name}
                  {lineDetail(l) && <div className="muted small">{lineDetail(l)}</div>}
                  <div className="muted small">{m(l.total)}</div>
                </td>
                <td className="num">{qty(l.quantity)}</td>
                <td className="num">{l.refundedQuantity ? qty(l.refundedQuantity) : ""}</td>
                <td className="num">
                  <input
                    className="qty-input"
                    inputMode="decimal"
                    value={qtys[l.id] ?? ""}
                    placeholder="0"
                    onChange={(e) => setQtys({ ...qtys, [l.id]: e.target.value })}
                    aria-label={`Refund ${l.name}`}
                  />{" "}
                  <button className="link small" onClick={() => setQtys({ ...qtys, [l.id]: String(l.quantity - l.refundedQuantity) })}>
                    all
                  </button>
                </td>
              </tr>
            ))}
            {lines.length === 0 && (
              <tr>
                <td colSpan={4} className="empty">
                  Every item was refunded; refund an amount instead.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      ) : (
        <label className="field">
          <span>Amount (spread over the whole bill, tax included; up to {m(left)})</span>
          <input className={`xl-input${valid || !amountText ? "" : " invalid"}`} inputMode="decimal" value={amountText} onChange={(e) => setAmountText(e.target.value)} />
        </label>
      )}
      <label className="field">
        <span>Give back as</span>
        <select value={method} onChange={(e) => setMethod(e.target.value as RefundMethod | "credit")} name="method">
          {methods.map((x) => (
            <option key={x} value={x}>
              {x === "credit" ? "Store credit (new voucher)" : x === "voucher" ? "Back on the voucher" : x === "points" ? "Back to points" : payLabel[x]}
            </option>
          ))}
        </select>
      </label>
      <div className="seg">
        {REASONS.map((r) => (
          <button key={r} className={reason === r ? "active" : ""} onClick={() => setReason(r)}>
            {r}
          </button>
        ))}
      </div>
      <label className="field">
        <span>Reason (required)</span>
        <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} name="reason" />
      </label>
      <ErrorBanner error={refund.error instanceof ApprovalCancelled ? null : refund.error} />
    </Modal>
  );
}

/** The credit notes of a bill, each with a reprint button. */
export function CreditNotes({ order: o }: { order: RestaurantOrder }) {
  const { sid, store, m } = useOutlet();
  const [err, setErr] = useState<string | null>(null);
  if (!o.refunds.length) return null;
  return (
    <div className="card" data-testid="credit-notes">
      <strong>Credit notes</strong>
      <table className="table small">
        <tbody>
          {o.refunds.map((r) => (
            <tr key={r.id}>
              <td className="strong">{r.creditNoteNo}</td>
              <td className="muted">{dateTime(r.createdAt, store?.timezone)}</td>
              <td>
                {payLabel[r.method] ?? r.method} · {r.reason}
              </td>
              <td className="num">{m(r.amount)}</td>
              <td className="actions">
                <button
                  className="small"
                  onClick={() => store && printCreditNote(sid, r.id, store).catch((e) => setErr(errorMessage(e)))}
                >
                  Print
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {err && <span className="error-text">{err}</span>}
    </div>
  );
}
