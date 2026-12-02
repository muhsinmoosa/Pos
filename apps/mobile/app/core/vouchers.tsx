import { useState } from "react";
import { Text, View } from "react-native";
import type { Voucher } from "@pos/api-client";
import { parseMoney } from "@pos/api-client";
import { api } from "../../src/api";
import { isApprovalCancelled, useApproval } from "../../src/approval";
import { ErrorText, KV, ListRow, methodName, PAY_METHODS, Screen, Section, useLoad, useMoney } from "../../src/core";
import { errorMessage } from "../../src/errors";
import { formatDateTime } from "../../src/format";
import { QrView } from "../../src/QrView";
import { useStore } from "../../src/session";
import { Button, Chips, Field, Row } from "../../src/ui";

/** Gift vouchers: check a balance, sell or give one. Spending a voucher is a payment method at the till. */
export default function Vouchers() {
  const { business, store } = useStore();
  const bid = business!.id;
  const { m, currency } = useMoney();
  const approve = useApproval();
  const list = useLoad(() => api.vouchers(bid, { active: true, limit: 50 }), [bid]);
  const [code, setCode] = useState("");
  const [shown, setShown] = useState<Voucher | null>(null);
  const [f, setF] = useState({ amount: "", sold: "sell" as "sell" | "give", method: "cash" });
  const [err, setErr] = useState("");
  const issue = async () => {
    setErr("");
    try {
      const amount = parseMoney(f.amount, currency);
      const v = await approve(
        (pin) => api.issueVoucher(bid, { storeId: store.id, amount, sold: f.sold === "sell", method: f.method, validDays: 365, approvalPin: pin }),
        "Giving away a voucher",
      );
      setShown(v);
      setF({ ...f, amount: "" });
      list.reload();
    } catch (e) {
      if (!isApprovalCancelled(e)) setErr(errorMessage(e));
    }
  };
  return (
    <Screen loading={list.loading} onRefresh={list.reload}>
      <Section title="Check a voucher">
        <Row style={{ alignItems: "flex-end" }}>
          <View style={{ flex: 1 }}>
            <Field label="Code" value={code} onChangeText={setCode} autoCapitalize="characters" />
          </View>
          <Button title="Check" onPress={() => void api.voucher(bid, code).then(setShown, (e) => setErr(errorMessage(e)))} disabled={!code.trim()} style={{ marginBottom: 12 }} />
        </Row>
      </Section>
      {shown ? (
        <Section title={shown.code}>
          <View style={{ alignItems: "center" }}>
            <QrView text={shown.code} size={180} />
          </View>
          <KV label="Left" value={m(shown.balance)} strong />
          <KV label="Value" value={m(shown.initial)} />
          <KV label="Expires" value={shown.expiresAt ? formatDateTime(shown.expiresAt) : "Never"} />
          {shown.voided ? <Text>Cancelled</Text> : null}
        </Section>
      ) : null}
      <Section title="New voucher">
        <Chips options={["sell", "give"] as const} value={f.sold} onChange={(sold) => setF({ ...f, sold })} labels={{ sell: "Sell", give: "Give away (manager)" }} />
        <Field label="Value" value={f.amount} onChangeText={(amount) => setF({ ...f, amount })} keyboardType="decimal-pad" />
        {f.sold === "sell" ? (
          <Chips options={PAY_METHODS} value={f.method as (typeof PAY_METHODS)[number]} onChange={(method) => setF({ ...f, method })} labels={Object.fromEntries(PAY_METHODS.map((x) => [x, methodName(x)]))} />
        ) : null}
        <ErrorText text={err || list.error} />
        <Button title="Issue voucher" onPress={() => void issue()} disabled={!(parseMoney(f.amount, currency) > 0)} />
      </Section>
      <Section title="Usable vouchers">
        {(list.data ?? []).map((v) => (
          <ListRow key={v.id} title={v.code} sub={v.customerName || (v.kind === "gift" ? "Gift voucher" : "Store credit")} right={m(v.balance)} onPress={() => setShown(v)} />
        ))}
      </Section>
    </Screen>
  );
}
