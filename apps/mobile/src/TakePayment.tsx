import { useEffect, useRef, useState } from "react";
import { Image, Modal, Text, View } from "react-native";
import type { CardTerminal, PaymentIntent } from "@pos/api-client";
import { ApiError, cardTerminalsFor } from "@pos/api-client";
import { api } from "./api";
import { errorMessage } from "./errors";
import { formatMoney } from "./format";
import { QrView } from "./QrView";
import { useStore } from "./session";
import { Button, Muted, Row, s } from "./ui";
import { colors, space } from "./theme";

/**
 * Takes a payment by dynamic UPI QR or card terminal for any module's pay sheet (same contract as the desktop's
 * components/TakePayment.tsx): onPaid gets the succeeded intent; send its id with the module payment (intentId).
 * A UPI provider's QR code (Settings → Payments on the desktop) comes as a picture and finishes by itself once paid;
 * otherwise the cashier confirms the UPI payment.
 * When the store has several card terminals the phone asks which one once and remembers it while the app runs.
 */
const counterTerminal: Record<string, string> = {};

/** Payments the provider settles: cards and a UPI provider's QR codes. */
const polled = (p: PaymentIntent) => p.providerConfirmed ?? p.method === "card";

export function TakePayment({
  visible,
  method,
  amount,
  refModule,
  refId,
  refNo,
  onPaid,
  onClose,
}: {
  visible: boolean;
  method: "upi" | "card";
  amount: number;
  refModule?: string;
  refId?: string;
  refNo?: string;
  onPaid: (p: PaymentIntent) => void;
  onClose: () => void;
}) {
  const { store, currency } = useStore();
  const [p, setP] = useState<PaymentIntent | null>(null);
  // A provider's QR picture comes only with the start; later reads leave it out.
  const [qrImage, setQrImage] = useState("");
  const [tick, setTick] = useState(0);
  const [err, setErr] = useState("");
  const [choose, setChoose] = useState<CardTerminal[] | null>(null);
  const startedFor = useRef("");

  const start = (terminal?: string) => {
    setErr("");
    api.startPayment(store.id, { method, amount, refModule, refId, refNo, terminal }).then(
      (x) => {
        if (x.terminal) counterTerminal[store.id] = x.terminal;
        setQrImage(x.qrImage ?? "");
        setP(x);
      },
      async (e) => {
        if (method === "card" && e instanceof ApiError && e.body.field === "terminal") {
          const list = await api.growthSettings(store.businessId).then((g) => cardTerminalsFor(g.payments, store.id), () => []);
          if (list.length > 1) {
            delete counterTerminal[store.id];
            return setChoose(list);
          }
        }
        setErr(errorMessage(e));
      },
    );
  };

  useEffect(() => {
    if (!visible) {
      startedFor.current = "";
      setP(null);
      setQrImage("");
      setErr("");
      setChoose(null);
      return;
    }
    const key = `${method}:${amount}:${refId}`;
    if (startedFor.current === key) return;
    startedFor.current = key;
    start(method === "card" ? counterTerminal[store.id] : undefined);
  }, [visible, method, amount, refModule, refId, refNo, store.id]);

  useEffect(() => {
    if (!p || !polled(p) || p.status !== "pending") return;
    const t = setTimeout(
      () =>
        api.payment(store.id, p.id).then(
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
  }, [p, store.id, tick]);

  useEffect(() => {
    if (p?.status === "succeeded") onPaid(p);
  }, [p, onPaid]);

  const cancel = async () => {
    if (p?.status === "pending") {
      try {
        await api.cancelPayment(store.id, p.id);
      } catch {
        // The customer paid just as the cashier cancelled: the payment stands, so finish it.
        const now = await api.payment(store.id, p.id).catch(() => null);
        if (now?.status === "succeeded") return setP(now);
      }
    }
    onClose();
  };
  const viaProvider = !!p && p.method === "upi" && polled(p);

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => void cancel()}>
      <View style={{ flex: 1, padding: space.xl, gap: space.lg, alignItems: "center", backgroundColor: colors.bg }}>
        <Text style={s.h2}>{method === "upi" ? "Pay by UPI" : "Pay by card"}</Text>
        <Text style={{ fontSize: 34, fontWeight: "700", color: colors.text }}>{formatMoney(amount, currency)}</Text>
        {p?.method === "upi" && p.link ? <QrView text={p.link} size={260} /> : null}
        {viaProvider && qrImage && p?.status === "pending" ? (
          <Image source={{ uri: qrImage }} style={{ width: 280, height: 280, backgroundColor: "#fff" }} resizeMode="contain" accessibilityLabel="UPI payment QR" />
        ) : null}
        {p?.method === "upi" && !viaProvider ? <Muted>Scan with any UPI app. Tap “Payment received” once it shows in your UPI app.</Muted> : null}
        {viaProvider && p?.status === "pending" ? <Muted>Scan with any UPI app. This closes by itself as soon as the payment arrives.</Muted> : null}
        {viaProvider && p?.status === "failed" ? (
          <Text style={s.body}>Not paid: {p.error || "the payment failed"}. Cancel and try again, or take the payment another way.</Text>
        ) : null}
        {p?.method === "card" ? (
          <Text style={s.body}>{p.status === "pending" ? "Waiting for the card on the terminal…" : p.status === "failed" ? `Declined: ${p.error}` : p.status}</Text>
        ) : null}
        {choose && !p ? (
          <View style={{ gap: space.sm, alignSelf: "stretch" }}>
            <Text style={s.body}>Which card terminal is at this counter?</Text>
            {choose.map((t) => (
              <Button
                key={t.id}
                title={t.name}
                variant="secondary"
                onPress={() => {
                  setChoose(null);
                  start(t.id);
                }}
              />
            ))}
          </View>
        ) : null}
        {err ? <Text style={{ color: colors.danger }}>{err}</Text> : null}
        <Row>
          <Button title="Cancel" variant="secondary" onPress={() => void cancel()} />
          {p?.method === "upi" && !viaProvider && p.status === "pending" ? (
            <Button title="Payment received" onPress={() => void api.confirmPayment(store.id, p.id).then(setP, (e) => setErr(errorMessage(e)))} />
          ) : null}
        </Row>
      </View>
    </Modal>
  );
}
