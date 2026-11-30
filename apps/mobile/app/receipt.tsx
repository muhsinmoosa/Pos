import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import { useSession } from "../src/session";
import { getCurrentReceipt, printReceipt, shareReceiptPdf, shareReceiptText } from "../src/receipt";
import { ReceiptView } from "../src/ReceiptView";
import { formatMoney } from "../src/format";
import { showError } from "../src/errors";
import { Button, Empty, H1, Row, s } from "../src/ui";
import { colors, space } from "../src/theme";

export default function Receipt() {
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
      <ReceiptView r={r} store={store} business={business} />
      <Row style={{ gap: space.sm }}>
        <Button title="Share PDF" variant="secondary" style={{ flex: 1 }} disabled={busy} onPress={run(() => shareReceiptPdf(r, store, business))} />
        <Button title="Share text" variant="secondary" style={{ flex: 1 }} disabled={busy} onPress={run(() => shareReceiptText(r, store, business))} />
        <Button title="Print" variant="secondary" style={{ flex: 1 }} disabled={busy} onPress={run(() => printReceipt(r, store, business))} />
      </Row>
      <Button title="New sale" big onPress={() => router.back()} />
    </ScrollView>
  );
}
