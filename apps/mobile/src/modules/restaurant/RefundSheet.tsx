// Refund a paid bill from the phone (billing counter), like the desktop: portions of items (their service/packaging
// charges follow) or an amount over the whole bill (all that is left by default), how it goes back and a reason. A
// manager approves (or gives a PIN). The credit note is listed on the order; printing it is on the desktop app.
import { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { parseMoney, toMoneyInput, type RefundMethod, type RestaurantOrder, type RestaurantRefund } from "@pos/api-client";
import * as Crypto from "expo-crypto";
import { api } from "../../api";
import { useStore } from "../../session";
import { errorMessage } from "../../errors";
import { isApprovalCancelled, useApproval } from "../../approval";
import { formatMoney, formatQty } from "../../format";
import { chosenRefundLines, refundableLines, refundLeft } from "./refund";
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
  const [mode, setMode] = useState<"lines" | "amount">("lines");
  const [qtys, setQtys] = useState<Record<string, string>>({});
  const [amount, setAmount] = useState(toMoneyInput(left, currency));
  const [way, setWay] = useState<Way>("cash");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (visible) {
      setAmount(toMoneyInput(o.total - o.refunded, currency));
      setQtys({});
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
  const lines = refundableLines(o.lines);
  const chosen = chosenRefundLines(o.lines, qtys);
  const valid =
    reason.trim().length > 0 &&
    (mode === "lines" ? chosen.lines.length > 0 && !chosen.error : Number.isFinite(value) && value > 0 && value <= left);
  const refund = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await approve(
        (pin) =>
          api.restaurant.refund(store.id, o.id, {
            id: id.current,
            lines: mode === "lines" ? chosen.lines : undefined,
            amount: mode === "amount" ? value : undefined,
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
            <Chips options={["lines", "amount"] as const} value={mode} onChange={setMode} labels={{ lines: "By item", amount: "An amount" }} />
            {mode === "lines" ? (
              <>
                {lines.map((l) => (
                  <Row key={l.id} style={{ gap: space.sm }}>
                    <View style={{ flex: 1 }}>
                      <Text style={s.body}>{l.name}</Text>
                      <Muted>
                        {formatQty(l.quantity)} sold · {formatMoney(l.total, currency)}
                        {l.refundedQuantity ? ` · ${formatQty(l.refundedQuantity)} refunded` : ""}
                      </Muted>
                    </View>
                    <View style={{ width: 90 }}>
                      <Field
                        label="Refund"
                        value={qtys[l.id] ?? ""}
                        placeholder="0"
                        onChangeText={(t) => setQtys({ ...qtys, [l.id]: t })}
                        keyboardType="decimal-pad"
                        accessibilityLabel={`Refund ${l.name}`}
                      />
                    </View>
                    <Button title="All" variant="ghost" onPress={() => setQtys({ ...qtys, [l.id]: String(refundLeft(l)) })} />
                  </Row>
                ))}
                {lines.length === 0 ? <Muted>Every item was refunded; refund an amount instead.</Muted> : null}
                {chosen.error ? <Text style={{ color: colors.danger }}>{chosen.error}</Text> : null}
              </>
            ) : (
              <Field
                label={`Amount, spread over the whole bill (up to ${formatMoney(left, currency)})`}
                value={amount}
                onChangeText={setAmount}
                keyboardType="decimal-pad"
              />
            )}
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
