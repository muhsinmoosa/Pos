import type { PaymentIntent } from "@pos/api-client";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../lib/api";
import { money } from "../lib/format";
import { showOnCustomerDisplay } from "../lib/hardware/display";
import { useSession } from "../lib/session";
import { Modal } from "./Modal";
import { QrCode } from "./QrCode";

/**
 * Takes a payment by dynamic UPI QR or on the card terminal, for any module's pay screen:
 *
 *   <TakePayment method="upi" amount={due} refModule="retail" refId={saleId} refNo="MAIN-12"
 *     onPaid={(intent) => addPayment({ method: "upi", amount: intent.amount, intentId: intent.id })} onClose={…} />
 *
 * UPI: shows the QR (also on the customer display); the cashier confirms when the money shows in the UPI app.
 * Card: pushes the amount to the terminal and polls until it is approved or declined.
 */
export function TakePayment({
  method,
  amount,
  refModule,
  refId,
  refNo,
  onPaid,
  onClose,
}: {
  method: "upi" | "card";
  amount: number;
  refModule?: string;
  refId?: string;
  refNo?: string;
  onPaid: (p: PaymentIntent) => void;
  onClose: () => void;
}) {
  const { store, currency } = useSession();
  const sid = store!.id;
  const [p, setP] = useState<PaymentIntent | null>(null);
  const [err, setErr] = useState("");
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api.startPayment(sid, { method, amount, refModule, refId, refNo }).then(
      (x) => {
        setP(x);
        if (x.link) showOnCustomerDisplay({ storeName: store!.name, currency, lines: [], total: amount, message: "Scan to pay", qr: x.link });
      },
      (e) => setErr(errorMessage(e)),
    );
  }, [sid, method, amount, refModule, refId, refNo, store, currency]);

  // Card: poll the terminal.
  useEffect(() => {
    if (!p || p.method !== "card" || p.status !== "pending") return;
    const t = setTimeout(() => api.payment(sid, p.id).then(setP, (e) => setErr(errorMessage(e))), 1500);
    return () => clearTimeout(t);
  }, [p, sid]);

  useEffect(() => {
    if (p?.status === "succeeded") onPaid(p);
  }, [p, onPaid]);

  const cancel = async () => {
    if (p?.status === "pending") await api.cancelPayment(sid, p.id).catch(() => undefined);
    onClose();
  };
  const confirm = () => api.confirmPayment(sid, p!.id).then(setP, (e) => setErr(errorMessage(e)));

  return (
    <Modal
      title={method === "upi" ? "Pay by UPI" : "Pay by card"}
      onClose={() => void cancel()}
      footer={
        <>
          <button onClick={() => void cancel()}>Cancel</button>
          {p?.method === "upi" && p.status === "pending" && (
            <button className="primary" onClick={() => void confirm()}>
              Payment received
            </button>
          )}
        </>
      }
    >
      <div className="c">
        <div className="big-num">{money(amount, currency)}</div>
        {p?.method === "upi" && p.link && <QrCode text={p.link} size={240} label="UPI payment QR" />}
        {p?.method === "upi" && <p className="muted small">Ask the customer to scan with any UPI app. Confirm once the payment shows in your UPI app.</p>}
        {p?.method === "card" && <p>{p.status === "pending" ? "Waiting for the card on the terminal…" : p.status === "failed" ? `Declined: ${p.error}` : p.status}</p>}
        {!p && !err && <p className="muted">Starting…</p>}
        {err && <div className="banner error">{err}</div>}
      </div>
    </Modal>
  );
}
