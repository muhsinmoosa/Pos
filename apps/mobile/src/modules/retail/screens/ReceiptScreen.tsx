import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import { useSession } from "../../../session";
import { getCurrentReceipt, printReceipt, shareReceiptPdf, shareReceiptText } from "../receipt";
import { ReceiptView } from "../ReceiptView";
import { SendBillButton } from "../SendBill";
import { formatMoney } from "../../../format";
import { showError } from "../../../errors";
import { Button, Empty, H1, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

export function ReceiptScreen() {
  const { store, business } = useSession();
  const currency = business?.currency ?? "INR";
  const r = getCurrentReceipt();
  const [busy, setBusy] = useState(false);
  if (!r || !store) return <Empty text="No receipt." />;

  const run = (f: () => Promise<void>) => async () => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      showError(e, "Could not share receipt");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView style={s.screen} contentContainerStyle={[s.content, { maxWidth: 560, width: "100%", alignSelf: "center" }]}>
      {r.change ? (
        <View style={{ alignItems: "center", padding: space.lg, backgroundColor: colors.successBg, borderRadius: 10 }}>
          <Text style={s.muted}>Change</Text>
          <H1>{formatMoney(r.change, currency)}</H1>
        </View>
      ) : null}
      <ReceiptView r={r} business={business} />
      <Row style={{ gap: space.sm }}>
        <Button title="Share PDF" variant="secondary" style={{ flex: 1 }} disabled={busy} onPress={run(() => shareReceiptPdf(r, business))} />
        <Button title="Share text" variant="secondary" style={{ flex: 1 }} disabled={busy} onPress={run(() => shareReceiptText(r, business))} />
        <Button title="Print" variant="secondary" style={{ flex: 1 }} disabled={busy} onPress={run(() => printReceipt(r, business))} />
      </Row>
      {r.refId && !r.pending && r.kind === "invoice" ? (
        <SendBillButton refId={r.refId} refNo={r.number} total={r.total} customerId={r.customerId} customerPhone={r.customerPhone} />
      ) : null}
      <Button title="New sale" big onPress={() => router.back()} />
    </ScrollView>
  );
}
