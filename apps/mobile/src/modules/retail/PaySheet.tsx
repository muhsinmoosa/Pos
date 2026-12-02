import { useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { PaymentInput, PaymentMethod } from "@pos/api-client";
import { formatMoney, parseMoney, toMoneyInput } from "../../format";
import { paid as sumPaid } from "./cart";
import { paymentLabel } from "./receipt";
import { Button, Chips, H2, Row, s } from "../../ui";
import { colors, space } from "../../theme";

const METHODS: PaymentMethod[] = ["cash", "card", "upi", "other"];

/** Quick cash amounts: exact, then the next round notes above the amount due. */
function quickCash(due: number, currency: string): number[] {
  const unit = parseMoney("1", currency); // minor units per major unit
  const out = new Set<number>([due]);
  for (const step of [10, 50, 100, 500, 2000]) {
    const v = Math.ceil(due / (step * unit)) * step * unit;
    if (v > due) out.add(v);
    if (out.size >= 4) break;
  }
  return [...out];
}

export function PaySheet({
  visible,
  total,
  currency,
  onClose,
  onComplete,
  busy,
  accountCredit = 0,
  title = "Payment",
}: {
  visible: boolean;
  total: number;
  currency: string;
  onClose: () => void;
  onComplete: (payments: PaymentInput[]) => void;
  busy: boolean;
  /** Credit left on the customer's account: "On account" is offered only when it covers the whole total. */
  accountCredit?: number;
  title?: string;
}) {
  const methods: PaymentMethod[] = accountCredit >= total && total > 0 ? [...METHODS, "account"] : METHODS;
  const [payments, setPayments] = useState<PaymentInput[]>([]);
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [amountText, setAmountText] = useState("");
  const [reference, setReference] = useState("");
  const m = (n: number) => formatMoney(n, currency);

  const paidSoFar = sumPaid(payments);
  const remaining = Math.max(0, total - paidSoFar);

  useEffect(() => {
    if (visible) {
      setPayments([]);
      setMethod("cash");
      setAmountText(toMoneyInput(total, currency));
      setReference("");
    }
  }, [visible, total, currency]);

  useEffect(() => {
    setAmountText(toMoneyInput(remaining, currency));
  }, [remaining, currency]);

  const amount = parseMoney(amountText, currency);
  const validAmount = Number.isFinite(amount) && amount > 0;
  // Only cash can be more than what's due (the difference is change).
  const tooMuch = validAmount && method !== "cash" && amount > remaining;

  const withCurrent = useMemo(() => {
    if (!validAmount || tooMuch) return payments;
    return [...payments, { method, amount, ...(reference.trim() ? { reference: reference.trim() } : {}) }];
  }, [payments, method, amount, reference, validAmount, tooMuch]);
  const tendered = sumPaid(withCurrent);
  const change = Math.max(0, tendered - total);
  const canComplete = tendered >= total && !tooMuch;

  const addPayment = () => {
    if (!validAmount || tooMuch) return;
    setPayments(withCurrent);
    setReference("");
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>{title}</H2>
          <Button title="Cancel" variant="ghost" onPress={onClose} />
        </View>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
          <ScrollView contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
            <View style={{ alignItems: "center", paddingVertical: space.md }}>
              <Text style={s.muted}>Total due</Text>
              <Text style={{ fontSize: 40, fontWeight: "800", color: colors.text }}>{m(total)}</Text>
              {payments.length ? <Text style={s.body}>Remaining {m(remaining)}</Text> : null}
            </View>

            {payments.map((p, i) => (
              <Row key={i} style={{ justifyContent: "space-between" }}>
                <Text style={s.body}>
                  {paymentLabel(p.method)}
                  {p.reference ? ` · ${p.reference}` : ""}
                </Text>
                <Row>
                  <Text style={s.body}>{m(p.amount)}</Text>
                  <Pressable onPress={() => setPayments(payments.filter((_, j) => j !== i))} hitSlop={10}>
                    <Text style={{ color: colors.danger, fontSize: 18, paddingHorizontal: 8 }}>✕</Text>
                  </Pressable>
                </Row>
              </Row>
            ))}

            <Chips options={methods} value={method} onChange={setMethod} labels={{ upi: "UPI", account: "On account" }} />
            <Text style={s.label}>{method === "cash" ? "Cash tendered" : "Amount"}</Text>
            <TextInput
              value={amountText}
              onChangeText={setAmountText}
              keyboardType="decimal-pad"
              selectTextOnFocus
              style={[s.input, { fontSize: 28, minHeight: 64, textAlign: "center" }]}
            />
            {tooMuch ? <Text style={{ color: colors.danger }}>Only cash can be more than the amount due.</Text> : null}
            {method === "cash" && remaining > 0 ? (
              <View style={s.chips}>
                {quickCash(remaining, currency).map((v) => (
                  <Button key={v} title={m(v)} variant="secondary" onPress={() => setAmountText(toMoneyInput(v, currency))} />
                ))}
              </View>
            ) : null}
            {method === "account" ? <Text style={s.muted}>Added to what the customer owes ({m(accountCredit)} credit left).</Text> : null}
            {method === "card" || method === "upi" || method === "other" ? (
              <TextInput
                value={reference}
                onChangeText={setReference}
                placeholder="Reference / approval code (optional)"
                placeholderTextColor={colors.muted}
                style={s.input}
              />
            ) : null}

            {change > 0 ? (
              <View style={{ alignItems: "center", padding: space.md, backgroundColor: colors.successBg, borderRadius: 10 }}>
                <Text style={s.muted}>Change to give</Text>
                <Text style={{ fontSize: 32, fontWeight: "800", color: colors.success }}>{m(change)}</Text>
              </View>
            ) : null}

            {!canComplete && validAmount ? (
              <Button title={`Add ${paymentLabel(method)} ${m(amount)} (split)`} variant="secondary" onPress={addPayment} disabled={tooMuch} />
            ) : null}
            <Button
              title={canComplete ? "Complete sale" : `${m(total - tendered)} still due`}
              big
              disabled={!canComplete}
              loading={busy}
              onPress={() => onComplete(withCurrent)}
            />
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
