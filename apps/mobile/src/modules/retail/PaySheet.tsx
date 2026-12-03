import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { GrowthSettings, PaymentInput, PaymentIntent, PaymentMethod, Voucher } from "@pos/api-client";
import { hasCardTerminal, hasUpiQr } from "@pos/api-client";
import { api } from "../../api";
import { errorMessage } from "../../errors";
import { formatMoney, parseMoney, toMoneyInput } from "../../format";
import { Scanner } from "../../Scanner";
import { useStore } from "../../session";
import { TakePayment } from "../../TakePayment";
import { paid as sumPaid } from "./cart";
import { loyaltyOn, maxPointsAmount, pointsProblem } from "./growth";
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

const sumOf = (ps: PaymentInput[], keep: (p: PaymentInput) => boolean) => ps.filter(keep).reduce((a, p) => a + p.amount, 0);
const expired = (v: Voucher) => v.expiresAt != null && new Date(v.expiresAt).getTime() < Date.now();

export function PaySheet({
  visible,
  total,
  currency,
  onClose,
  onComplete,
  busy,
  accountCredit = 0,
  customer = null,
  growth = null,
  refId,
  refNo,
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
  /** The sale's customer: "Points" is offered when loyalty is on (their balance is read fresh). */
  customer?: { id: string; points?: number } | null;
  /** Core growth settings: loyalty, and the UPI QR / card terminal buttons. */
  growth?: GrowthSettings | null;
  /** The sale id (and number) the UPI QR / terminal payment is for. */
  refId?: string;
  refNo?: string;
  title?: string;
}) {
  const { store } = useStore();
  const loyalty = customer ? loyaltyOn(growth) : null;
  const methods: PaymentMethod[] = [
    ...METHODS,
    ...(accountCredit >= total && total > 0 ? (["account"] as const) : []),
    ...(loyalty ? (["points"] as const) : []),
    "voucher",
  ];
  const upiQr = hasUpiQr(growth?.payments);
  const terminal = hasCardTerminal(growth?.payments);
  const [payments, setPayments] = useState<PaymentInput[]>([]);
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [amountText, setAmountText] = useState("");
  const [reference, setReference] = useState("");
  const [points, setPoints] = useState<number | null>(null);
  const [voucherCode, setVoucherCode] = useState("");
  const [voucher, setVoucher] = useState<Voucher | null>(null);
  const [voucherErr, setVoucherErr] = useState("");
  const [checking, setChecking] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [taking, setTaking] = useState<{ method: "upi" | "card"; amount: number } | null>(null);
  const m = (n: number) => formatMoney(n, currency);

  const paidSoFar = sumPaid(payments);
  const remaining = Math.max(0, total - paidSoFar);
  const pointsLeft = loyalty && points != null ? points - sumOf(payments, (p) => p.method === "points") / loyalty.pointValue : 0;
  const voucherLeft = voucher ? voucher.balance - sumOf(payments, (p) => p.method === "voucher" && p.voucherCode === voucher.code) : 0;

  useEffect(() => {
    if (visible) {
      setPayments([]);
      setMethod("cash");
      setAmountText(toMoneyInput(total, currency));
      setReference("");
      setVoucherCode("");
      setVoucher(null);
      setVoucherErr("");
      setTaking(null);
    }
  }, [visible, total, currency]);

  // The customer's points balance, fresh (the picked customer may be minutes old).
  const customerId = customer?.id;
  const customerPoints = customer?.points;
  const withLoyalty = !!loyalty;
  useEffect(() => {
    setPoints(customerPoints ?? null);
    if (!visible || !customerId || !withLoyalty) return;
    let live = true;
    api.customerPoints(store.businessId, customerId, { limit: 1 }).then(
      (r) => live && setPoints(r.points),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [visible, customerId, customerPoints, withLoyalty, store.businessId]);

  // What the chosen method would take of what's left.
  const suggested = useCallback(
    (mt: PaymentMethod) => {
      if (mt === "points" && loyalty) return maxPointsAmount(loyalty, pointsLeft, remaining);
      if (mt === "voucher") return voucher && !voucher.voided && !expired(voucher) ? Math.max(0, Math.min(remaining, voucherLeft)) : remaining;
      return remaining;
    },
    [loyalty, pointsLeft, remaining, voucher, voucherLeft],
  );

  useEffect(() => {
    setAmountText(toMoneyInput(suggested(method), currency));
    // Only when what's left changes, not on every keystroke of the method's own state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remaining, currency]);

  const pick = (mt: PaymentMethod) => {
    setMethod(mt);
    setAmountText(toMoneyInput(suggested(mt), currency));
  };

  const checkVoucher = async (code = voucherCode) => {
    const c = code.trim().toUpperCase();
    if (!c) return;
    setVoucherCode(c);
    setChecking(true);
    setVoucherErr("");
    try {
      const v = await api.voucher(store.businessId, c);
      setVoucher(v);
      const left = v.balance - sumOf(payments, (p) => p.method === "voucher" && p.voucherCode === v.code);
      if (!v.voided && !expired(v)) setAmountText(toMoneyInput(Math.max(0, Math.min(remaining, left)), currency));
    } catch (e) {
      setVoucher(null);
      setVoucherErr(errorMessage(e));
    } finally {
      setChecking(false);
    }
  };

  const amount = parseMoney(amountText, currency);
  const validAmount = Number.isFinite(amount) && amount > 0;
  // Why the amount typed for this method can't be taken ("" = it can).
  const problem = !validAmount
    ? ""
    : method !== "cash" && amount > remaining
      ? "Only cash can be more than the amount due."
      : method === "points" && loyalty
        ? pointsProblem(loyalty, pointsLeft, amount, m)
        : method === "voucher"
          ? !voucher || voucher.code !== voucherCode.trim().toUpperCase()
            ? "Check the voucher first."
            : voucher.voided
              ? "This voucher was voided."
              : expired(voucher)
                ? "This voucher has expired."
                : amount > voucherLeft
                  ? `Only ${m(Math.max(0, voucherLeft))} left on it.`
                  : ""
          : "";
  const ok = validAmount && !problem;

  const withCurrent = useMemo(() => {
    if (!ok) return payments;
    return [
      ...payments,
      {
        method,
        amount,
        ...(reference.trim() && (method === "card" || method === "upi" || method === "other") ? { reference: reference.trim() } : {}),
        ...(method === "voucher" && voucher ? { voucherCode: voucher.code } : {}),
      },
    ];
  }, [payments, method, amount, reference, ok, voucher]);
  const tendered = sumPaid(withCurrent);
  const change = Math.max(0, tendered - total);
  const canComplete = tendered >= total && !problem;

  const addPayment = () => {
    if (!ok) return;
    setPayments(withCurrent);
    setReference("");
  };

  // TakePayment may report the same succeeded intent more than once: add it once.
  const onPaid = useCallback((intent: PaymentIntent) => {
    setTaking(null);
    setPayments((ps) =>
      ps.some((p) => p.intentId === intent.id)
        ? ps
        : [...ps, { method: intent.method, amount: intent.amount, intentId: intent.id, ...(intent.providerRef ? { reference: intent.providerRef } : {}) }],
    );
  }, []);

  // Money already taken by QR or terminal must not be forgotten silently.
  const close = () => {
    if (!payments.some((p) => p.intentId)) return onClose();
    Alert.alert("Leave without completing?", "Money was already taken by UPI QR or the card terminal. Complete the sale, or give it back.", [
      { text: "Stay", style: "cancel" },
      { text: "Leave", style: "destructive", onPress: onClose },
    ]);
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={close} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>{title}</H2>
          <Button title="Cancel" variant="ghost" onPress={close} />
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
                <Text style={[s.body, { flex: 1 }]}>
                  {paymentLabel(p.method)}
                  {p.voucherCode ? ` ${p.voucherCode}` : ""}
                  {p.method === "points" && loyalty ? ` · ${p.amount / loyalty.pointValue} pts` : ""}
                  {p.intentId ? (p.method === "upi" ? " · QR paid" : " · terminal") : ""}
                  {p.reference ? ` · ${p.reference}` : ""}
                </Text>
                <Row>
                  <Text style={s.body}>{m(p.amount)}</Text>
                  {/* Money taken by QR or terminal is in already: it stays on the bill. */}
                  {p.intentId ? null : (
                    <Pressable onPress={() => setPayments(payments.filter((_, j) => j !== i))} hitSlop={10}>
                      <Text style={{ color: colors.danger, fontSize: 18, paddingHorizontal: 8 }}>✕</Text>
                    </Pressable>
                  )}
                </Row>
              </Row>
            ))}

            <Chips options={methods} value={method} onChange={pick} labels={{ upi: "UPI", account: "On account", points: "Points", voucher: "Voucher" }} />

            {method === "points" && loyalty ? (
              <Text style={s.muted}>
                {points == null
                  ? "Reading the customer's points…"
                  : `${pointsLeft} points (worth ${m(pointsLeft * loyalty.pointValue)}) · 1 point = ${m(loyalty.pointValue)}${
                      loyalty.minRedeem > 1 ? ` · at least ${loyalty.minRedeem} at a time` : ""
                    }`}
              </Text>
            ) : null}

            {method === "voucher" ? (
              <>
                <Row>
                  <TextInput
                    value={voucherCode}
                    onChangeText={(t) => setVoucherCode(t.toUpperCase())}
                    onSubmitEditing={() => void checkVoucher()}
                    placeholder="Voucher or store credit code"
                    placeholderTextColor={colors.muted}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    style={[s.input, { flex: 1 }]}
                  />
                  <Button title="Scan" variant="secondary" onPress={() => setScanning(true)} />
                  <Button title="Check" onPress={() => void checkVoucher()} loading={checking} disabled={!voucherCode.trim()} />
                </Row>
                {voucherErr ? <Text style={{ color: colors.danger }}>{voucherErr}</Text> : null}
                {voucher && voucher.code === voucherCode.trim().toUpperCase() ? (
                  <Text style={s.muted}>
                    {voucher.kind === "store_credit" ? "Store credit" : "Gift voucher"}
                    {voucher.customerName ? ` · ${voucher.customerName}` : ""} · balance {m(Math.max(0, voucherLeft))}
                    {voucher.expiresAt ? ` · valid till ${new Date(voucher.expiresAt).toLocaleDateString()}` : ""}
                    {voucher.voided ? " · voided" : ""}
                  </Text>
                ) : null}
              </>
            ) : null}

            <Text style={s.label}>{method === "cash" ? "Cash tendered" : method === "points" ? "Amount paid with points" : "Amount"}</Text>
            <TextInput
              value={amountText}
              onChangeText={setAmountText}
              keyboardType="decimal-pad"
              selectTextOnFocus
              style={[s.input, { fontSize: 28, minHeight: 64, textAlign: "center" }]}
            />
            {problem ? <Text style={{ color: colors.danger }}>{problem}</Text> : null}
            {method === "cash" && remaining > 0 ? (
              <View style={s.chips}>
                {quickCash(remaining, currency).map((v) => (
                  <Button key={v} title={m(v)} variant="secondary" onPress={() => setAmountText(toMoneyInput(v, currency))} />
                ))}
              </View>
            ) : null}
            {method === "account" ? <Text style={s.muted}>Added to what the customer owes ({m(accountCredit)} credit left).</Text> : null}
            {(method === "upi" && upiQr) || (method === "card" && terminal) ? (
              <Button
                title={method === "upi" ? `Show UPI QR for ${ok ? m(amount) : "…"}` : `Charge ${ok ? m(amount) : "…"} on the terminal`}
                disabled={!ok}
                onPress={() => setTaking({ method: method as "upi" | "card", amount })}
              />
            ) : null}
            {method === "card" || method === "upi" || method === "other" ? (
              <TextInput
                value={reference}
                onChangeText={setReference}
                placeholder={
                  (method === "upi" && upiQr) || (method === "card" && terminal)
                    ? "Or paid another way: reference (optional)"
                    : "Reference / approval code (optional)"
                }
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

            {!canComplete && ok ? <Button title={`Add ${paymentLabel(method)} ${m(amount)} (split)`} variant="secondary" onPress={addPayment} /> : null}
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
      <Scanner
        visible={scanning}
        onClose={() => setScanning(false)}
        onScan={(code) => void checkVoucher(code)}
        title="Scan the voucher"
      />
      <TakePayment
        visible={!!taking}
        method={taking?.method ?? "upi"}
        amount={taking?.amount ?? 0}
        refModule="retail"
        refId={refId}
        refNo={refNo}
        onPaid={onPaid}
        onClose={() => setTaking(null)}
      />
    </Modal>
  );
}
