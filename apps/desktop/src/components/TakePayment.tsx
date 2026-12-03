import type { CardTerminal, PaymentIntent } from "@pos/api-client";
import { ApiError, cardTerminalsFor } from "@pos/api-client";
import { useCallback, useEffect, useRef, useState } from "react";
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
 * When the business uses a UPI provider (Settings → Payments), the provider's QR picture is shown instead and the
 * payment finishes by itself once the provider says it is paid.
 * Card: pushes the amount to this counter's terminal and polls until it is approved or declined. When the store has
 * several terminals the cashier picks one once; this computer remembers it (counterTerminal).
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
  // A provider's QR picture comes only with the start; later reads leave it out.
  const [qrImage, setQrImage] = useState("");
  const [err, setErr] = useState("");
  const [choose, setChoose] = useState<CardTerminal[] | null>(null);
  const started = useRef(false);

  const start = useCallback(
    (terminal?: string) => {
      setErr("");
      api.startPayment(sid, { method, amount, refModule, refId, refNo, terminal }).then(
        (x) => {
          setP(x);
          if (x.terminal) counterTerminal.set(sid, x.terminal);
          setQrImage(x.qrImage ?? "");
          if (x.link || x.qrImage)
            showOnCustomerDisplay({
              storeName: store!.name,
              currency,
              lines: [],
              total: amount,
              message: "Scan to pay",
              qr: x.link || undefined,
              qrImage: x.qrImage || undefined,
            });
        },
        async (e) => {
          // No terminal remembered here (or it was removed): let the cashier pick this counter's.
          if (method === "card" && e instanceof ApiError && e.body.field === "terminal") {
            const list = await api.growthSettings(store!.businessId).then((g) => cardTerminalsFor(g.payments, sid), () => []);
            if (list.length > 1) {
              counterTerminal.set(sid, "");
              return setChoose(list);
            }
          }
          setErr(errorMessage(e));
        },
      );
    },
    [sid, method, amount, refModule, refId, refNo, store, currency],
  );

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start(method === "card" ? counterTerminal.get(sid) || undefined : undefined);
  }, [start, method, sid]);

  // Card or a provider's QR: ask the server (which asks the provider) until it is settled.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!p || !polled(p) || p.status !== "pending") return;
    const t = setTimeout(
      () =>
        api.payment(sid, p.id).then(
          (x) => {
            setErr("");
            setP(x);
          },
          (e) => {
            setErr(errorMessage(e));
            setTick((n) => n + 1); // offline for a moment: keep asking
          },
        ),
      p.method === "upi" ? 2000 : 1500,
    );
    return () => clearTimeout(t);
  }, [p, sid, tick]);

  useEffect(() => {
    if (p?.status === "succeeded") onPaid(p);
  }, [p, onPaid]);

  const cancel = async () => {
    if (p?.status === "pending") {
      try {
        await api.cancelPayment(sid, p.id);
      } catch (e) {
        // The customer paid just as the cashier cancelled: the payment stands, so finish it.
        const now = await api.payment(sid, p.id).catch(() => null);
        if (now?.status === "succeeded") return setP(now);
        void e; // otherwise it is over either way (already cancelled or failed), or we are offline: close
      }
    }
    onClose();
  };
  const viaProvider = p?.method === "upi" && polled(p);
  const confirm = () => api.confirmPayment(sid, p!.id).then(setP, (e) => setErr(errorMessage(e)));

  return (
    <Modal
      title={method === "upi" ? "Pay by UPI" : "Pay by card"}
      onClose={() => void cancel()}
      footer={
        <>
          <button onClick={() => void cancel()}>Cancel</button>
          {p?.method === "upi" && !viaProvider && p.status === "pending" && (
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
        {viaProvider && qrImage && p.status === "pending" && <img className="qr-image" src={qrImage} alt="UPI payment QR" />}
        {p?.method === "upi" && !viaProvider && (
          <p className="muted small">Ask the customer to scan with any UPI app. Confirm once the payment shows in your UPI app.</p>
        )}
        {viaProvider && p.status === "pending" && (
          <p className="muted small">Ask the customer to scan with any UPI app. This closes by itself as soon as the payment arrives.</p>
        )}
        {viaProvider && p.status === "failed" && <p>Not paid: {p.error || "the payment failed"}. Cancel and try again, or take the payment another way.</p>}
        {viaProvider && p.status === "cancelled" && <p>This QR code was cancelled.</p>}
        {p?.method === "card" && <p>{p.status === "pending" ? "Waiting for the card on the terminal…" : p.status === "failed" ? `Declined: ${p.error}` : p.status}</p>}
        {choose && !p && (
          <div>
            <p>Which card terminal is at this counter?</p>
            <div className="row">
            {choose.map((t) => (
              <button
                key={t.id}
                onClick={() => {
                  setChoose(null);
                  start(t.id);
                }}
              >
                {t.name}
              </button>
            ))}
            </div>
          </div>
        )}
        {!p && !err && !choose && <p className="muted">Starting…</p>}
        {err && <div className="banner error">{err}</div>}
      </div>
    </Modal>
  );
}

/** Payments the provider settles: cards and a UPI provider's QR codes. (provider "upi_qr" = the cashier confirms.) */
const polled = (p: PaymentIntent) => p.providerConfirmed ?? p.method === "card";

/** The card terminal at this counter, per store, kept on this computer (Settings → Payments lists them). */
export const counterTerminal = {
  get(sid: string): string {
    try {
      return localStorage.getItem(`pos.cardTerminal.${sid}`) ?? "";
    } catch {
      return "";
    }
  },
  set(sid: string, id: string) {
    try {
      if (id) localStorage.setItem(`pos.cardTerminal.${sid}`, id);
      else localStorage.removeItem(`pos.cardTerminal.${sid}`);
    } catch {
      // storage off: the cashier picks again next time
    }
  },
};
