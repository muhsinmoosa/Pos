import { useCallback, useEffect, useState } from "react";
import { Modal, ScrollView, Text, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import * as Crypto from "expo-crypto";
import type { PaymentMethod, Sale } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { hasRole } from "../../../roles";
import { receiptFromSale, shareReceiptPdf, shareReceiptText } from "../receipt";
import { ReceiptView } from "../ReceiptView";
import { formatDateTime, formatMoney, formatQty, isWeighed, parseQty, roundQty } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Button, Card, Chips, Field, H2, Loading, Muted, Row, SwitchRow, s } from "../../../ui";
import { colors, space } from "../../../theme";

export function SaleScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { store, business, currency, roles } = useStore();
  // Money goes back to the customer: managers and business owners/admins only (can_refund).
  const mayRefund = hasRole(roles, "manager");
  const [sale, setSale] = useState<Sale | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refunding, setRefunding] = useState(false);
  const m = (n: number) => formatMoney(n, currency);

  const load = useCallback(() => {
    api.retail.sale(store.id, id).then(setSale, (e) => setError(errorMessage(e)));
  }, [store.id, id]);
  useEffect(load, [load]);

  if (error) return <Muted>{error}</Muted>;
  if (!sale) return <Loading />;
  const refundable = sale.lines.some((l) => l.quantity - l.refundedQuantity > 0);
  const r = receiptFromSale(sale);

  return (
    <ScrollView style={s.screen} contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]}>
      <ReceiptView r={r} store={store} business={business} />
      {sale.refunds.length ? (
        <Card style={{ gap: space.sm }}>
          <H2>Refunds</H2>
          {sale.refunds.map((rf) => (
            <Row key={rf.id} style={{ justifyContent: "space-between" }}>
              <Muted>
                {formatDateTime(rf.createdAt)} · {rf.method}
                {rf.reason ? ` · ${rf.reason}` : ""}
              </Muted>
              <Text style={s.body}>−{m(rf.amount)}</Text>
            </Row>
          ))}
        </Card>
      ) : null}
      <Row style={{ gap: space.sm }}>
        <Button title="Share PDF" variant="secondary" style={{ flex: 1 }} onPress={() => shareReceiptPdf(r, store, business).catch(showError)} />
        <Button title="Share text" variant="secondary" style={{ flex: 1 }} onPress={() => shareReceiptText(r, store, business).catch(showError)} />
      </Row>
      {refundable && mayRefund ? <Button title="Refund…" variant="danger" big onPress={() => setRefunding(true)} /> : null}
      <RefundSheet
        visible={refunding}
        sale={sale}
        currency={currency}
        onClose={() => setRefunding(false)}
        onDone={() => {
          setRefunding(false);
          load();
        }}
      />
    </ScrollView>
  );
}

const METHODS: PaymentMethod[] = ["cash", "card", "upi", "other"];

function RefundSheet({
  visible,
  sale,
  currency,
  onClose,
  onDone,
}: {
  visible: boolean;
  sale: Sale;
  currency: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { store } = useStore();
  const [qty, setQty] = useState<Record<string, string>>({});
  const [method, setMethod] = useState<PaymentMethod>(sale.payments[0]?.method ?? "cash");
  const [reason, setReason] = useState("");
  const [restock, setRestock] = useState(true);
  const [busy, setBusy] = useState(false);
  // One id per open sheet, so a retried tap can't refund twice.
  const [refundId, setRefundId] = useState(() => Crypto.randomUUID());
  const m = (n: number) => formatMoney(n, currency);

  useEffect(() => {
    if (visible) {
      setQty({});
      setReason("");
      setRestock(true);
      setRefundId(Crypto.randomUUID());
    }
  }, [visible]);

  const lines = sale.lines
    .map((l) => ({ l, left: roundQty(l.quantity - l.refundedQuantity), q: parseQty(qty[l.id] ?? "0") }))
    .filter((x) => x.left > 0);
  const chosen = lines.filter((x) => Number.isFinite(x.q) && x.q > 0);
  const invalid = lines.some((x) => !Number.isFinite(x.q) || x.q < 0 || x.q > x.left);
  // Estimate: proportional share of the line total; the server computes the real amount.
  const estimate = chosen.reduce((a, x) => a + Math.round((x.l.total * x.q) / x.l.quantity), 0);

  const submit = async () => {
    setBusy(true);
    try {
      await api.retail.refund(store.id, sale.id, {
        id: refundId,
        lines: chosen.map((x) => ({ lineId: x.l.id, quantity: x.q })),
        method,
        reason: reason.trim() || undefined,
        restock,
      });
      onDone();
    } catch (e) {
      showError(e, "Refund failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>Refund {sale.receiptNo}</H2>
          <Button title="Cancel" variant="ghost" onPress={onClose} />
        </View>
        <ScrollView contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
          {lines.map(({ l, left, q }) => (
            <Card key={l.id} style={{ gap: space.sm }}>
              <Row style={{ justifyContent: "space-between" }}>
                <Text style={[s.body, { flex: 1 }]}>{l.name}</Text>
                <Button
                  title="All"
                  variant="ghost"
                  onPress={() => setQty({ ...qty, [l.id]: String(left) })}
                />
              </Row>
              <Muted>
                Sold {formatQty(l.quantity, l.unit)} · refundable {formatQty(left, l.unit)} · line total {m(l.total)}
              </Muted>
              <Field
                label={`Quantity to refund${isWeighed(l.unit) ? ` (${l.unit})` : ""}`}
                value={qty[l.id] ?? ""}
                onChangeText={(t) => setQty({ ...qty, [l.id]: t })}
                keyboardType="decimal-pad"
                placeholder="0"
              />
              {Number.isFinite(q) && q > left ? <Text style={{ color: colors.danger }}>At most {formatQty(left, l.unit)}</Text> : null}
            </Card>
          ))}
          <Text style={s.label}>Refund method</Text>
          <Chips options={METHODS} value={method} onChange={setMethod} labels={{ upi: "UPI" }} />
          <Field label="Reason" value={reason} onChangeText={setReason} placeholder="Damaged, wrong item…" />
          <SwitchRow label="Put items back in stock" value={restock} onChange={setRestock} />
          <Button
            title={chosen.length ? `Refund about ${m(estimate)}` : "Choose items to refund"}
            variant="danger"
            big
            disabled={!chosen.length || invalid}
            loading={busy}
            onPress={submit}
          />
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}
