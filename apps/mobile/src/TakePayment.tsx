import { useEffect, useRef, useState } from "react";
import { Modal, Text, View } from "react-native";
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
 * When the store has several card terminals the phone asks which one once and remembers it while the app runs.
 */
const counterTerminal: Record<string, string> = {};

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
  const [err, setErr] = useState("");
  const [choose, setChoose] = useState<CardTerminal[] | null>(null);
  const startedFor = useRef("");

  const start = (terminal?: string) => {
    setErr("");
    api.startPayment(store.id, { method, amount, refModule, refId, refNo, terminal }).then(
      (x) => {
        if (x.terminal) counterTerminal[store.id] = x.terminal;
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
    if (!p || p.method !== "card" || p.status !== "pending") return;
    const t = setTimeout(() => api.payment(store.id, p.id).then(setP, (e) => setErr(errorMessage(e))), 1500);
    return () => clearTimeout(t);
  }, [p, store.id]);

  useEffect(() => {
    if (p?.status === "succeeded") onPaid(p);
  }, [p, onPaid]);

  const cancel = async () => {
    if (p?.status === "pending") await api.cancelPayment(store.id, p.id).catch(() => undefined);
    onClose();
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => void cancel()}>
      <View style={{ flex: 1, padding: space.xl, gap: space.lg, alignItems: "center", backgroundColor: colors.bg }}>
        <Text style={s.h2}>{method === "upi" ? "Pay by UPI" : "Pay by card"}</Text>
        <Text style={{ fontSize: 34, fontWeight: "700", color: colors.text }}>{formatMoney(amount, currency)}</Text>
        {p?.method === "upi" && p.link ? <QrView text={p.link} size={260} /> : null}
        {p?.method === "upi" ? <Muted>Scan with any UPI app. Tap “Payment received” once it shows in your UPI app.</Muted> : null}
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
          {p?.method === "upi" && p.status === "pending" ? (
            <Button title="Payment received" onPress={() => void api.confirmPayment(store.id, p.id).then(setP, (e) => setErr(errorMessage(e)))} />
          ) : null}
        </Row>
      </View>
    </Modal>
  );
}
