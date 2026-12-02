// Refund a paid bill from the phone (billing counter): an amount over the whole bill (all that is left by default),
// how it goes back and a reason. A manager approves (or gives a PIN). The credit note is listed on the order; refunds
// by item and printing the credit note are on the desktop app.
import { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { parseMoney, toMoneyInput, type RefundMethod, type RestaurantOrder, type RestaurantRefund } from "@pos/api-client";
import * as Crypto from "expo-crypto";
import { api } from "../../api";
import { useStore } from "../../session";
import { errorMessage } from "../../errors";
import { isApprovalCancelled, useApproval } from "../../approval";
import { formatMoney } from "../../format";
import { Button, Chips, Field, H2, Muted, Row, s } from "../../ui";
import { colors, space } from "../../theme";

type Way = RefundMethod | "credit";
const wayLabel: Record<Way, string> = {
  cash: "Cash",
  card: "Card",
  upi: "UPI",
  other: "Other",
  account: "Off account",
  points: "To points",
  voucher: "To voucher",
  credit: "Store credit",
};

export function RefundSheet({ order: o, visible, onClose, onDone }: { order: RestaurantOrder; visible: boolean; onClose: () => void; onDone: (r: RestaurantRefund) => void }) {
  const { store, currency } = useStore();
  const approve = useApproval();
  const left = o.total - o.refunded;
  const id = useRef(Crypto.randomUUID());
  const [amount, setAmount] = useState(toMoneyInput(left, currency));
  const [way, setWay] = useState<Way>("cash");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (visible) {
      setAmount(toMoneyInput(o.total - o.refunded, currency));
      setError(null);
    }
  }, [visible, o.total, o.refunded, currency]);
  const paid = new Set(o.payments.map((p) => p.method));
  const ways: Way[] = ["cash", "card", "upi", "other"];
  if (o.customerId) ways.push("account");
  if (paid.has("points")) ways.push("points");
  if (paid.has("voucher")) ways.push("voucher");
  ways.push("credit");
  const value = parseMoney(amount, currency);
  const valid = Number.isFinite(value) && value > 0 && value <= left && reason.trim().length > 0;
  const refund = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await approve(
        (pin) =>
          api.restaurant.refund(store.id, o.id, {
            id: id.current,
            amount: value,
            method: way === "credit" ? "voucher" : way,
            storeCredit: way === "credit" || undefined,
            reason: reason.trim(),
            approvalPin: pin,
          }),
        `Refund ${o.invoiceNo || o.orderNo}`,
      );
      id.current = Crypto.randomUUID();
      onDone(r);
    } catch (e) {
      if (!isApprovalCancelled(e)) setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={s.screen}>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
          <ScrollView contentContainerStyle={{ padding: space.md, gap: space.sm }} keyboardShouldPersistTaps="handled">
            <H2>Refund {o.invoiceNo || o.orderNo}</H2>
            <Muted>
              Paid {formatMoney(o.total, currency)}
              {o.refunded ? ` · refunded ${formatMoney(o.refunded, currency)}` : ""}. A manager approves. Food isn't returned to stock.
            </Muted>
            <Field label={`Amount (up to ${formatMoney(left, currency)})`} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />
            <Text style={s.label}>Give back as</Text>
            <Chips options={ways} value={way} onChange={setWay} labels={wayLabel} />
            <View style={{ height: space.sm }} />
            <Field label="Reason (required)" value={reason} onChangeText={setReason} maxLength={300} />
            {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
            <Row style={{ gap: space.sm }}>
              <Button title="Back" variant="secondary" onPress={onClose} />
              <Button title="Refund" variant="danger" onPress={refund} disabled={!valid} loading={busy} />
            </Row>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
