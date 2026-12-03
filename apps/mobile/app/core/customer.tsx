import { useEffect, useState } from "react";
import { Alert, Text } from "react-native";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import * as Print from "expo-print";
import type { Customer } from "@pos/api-client";
import { parseMoney, toMoneyInput } from "@pos/api-client";
import { api } from "../../src/api";
import { ErrorText, KV, methodName, PAY_METHODS, Screen, Section, useLoad, useMoney } from "../../src/core";
import { errorMessage, showError } from "../../src/errors";
import { formatDateTime } from "../../src/format";
import { isBusinessAdmin } from "../../src/roles";
import { useStore } from "../../src/session";
import { Button, Chips, Field, Muted, Row, SwitchRow, s } from "../../src/ui";

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** One customer: details (edit), statement, collect dues, points; or a new customer (id=new). */
export default function CustomerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { business, store, roles } = useStore();
  const bid = business!.id;
  const admin = isBusinessAdmin(roles);
  const { m, currency } = useMoney();
  const nav = useNavigation();
  const isNew = id === "new";
  const c = useLoad<Customer | null>(() => (isNew ? Promise.resolve(null) : api.customer(bid, id)), [bid, id]);
  const ledger = useLoad(() => (isNew ? Promise.resolve([]) : api.customerLedger(bid, id, { limit: 100 })), [bid, id]);
  const points = useLoad(() => (isNew ? Promise.resolve(null) : api.customerPoints(bid, id, { limit: 30 })), [bid, id]);
  const [f, setF] = useState({ name: "", phone: "", email: "", taxId: "", region: "", address: "", notes: "", creditLimit: "0", messageOptIn: false, marketingOptIn: false, birthday: "" });
  const [pay, setPay] = useState({ amount: "", method: "cash" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    const x = c.data;
    if (x) {
      setF({ ...x, creditLimit: toMoneyInput(x.creditLimit, currency), birthday: x.birthday ?? "" });
      nav.setOptions({ title: x.name });
    } else if (isNew) nav.setOptions({ title: "New customer" });
  }, [c.data, currency, isNew, nav]);

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      const body = { ...f, creditLimit: parseMoney(f.creditLimit || "0", currency) || 0 };
      const saved = isNew ? await api.createCustomer(bid, body) : await api.updateCustomer(bid, id, body);
      if (isNew) router.replace(`/core/customer?id=${saved.id}`);
      else c.setData(saved);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const collect = async () => {
    try {
      const amount = parseMoney(pay.amount, currency);
      c.setData(await api.payDues(bid, id, { storeId: store.id, amount, method: pay.method }));
      setPay({ ...pay, amount: "" });
      ledger.reload();
    } catch (e) {
      showError(e, "Could not record the payment");
    }
  };

  const statement = async () => {
    const cu = c.data!;
    const rows = (ledger.data ?? [])
      .slice()
      .reverse()
      .map((e) => `<tr><td>${esc(formatDateTime(e.createdAt))}</td><td>${esc(e.kind)} ${esc(e.refNo || e.note)}</td><td align="right">${esc(m(e.amount))}</td><td align="right">${esc(m(e.balance))}</td></tr>`)
      .join("");
    await Print.printAsync({
      html: `<html><body style="font-family:sans-serif"><h2>${esc(business!.legalName || business!.name)}</h2><h3>Statement: ${esc(cu.name)}</h3>
<table width="100%" cellpadding="4">${rows}</table><p><b>Balance due: ${esc(m(cu.balance))}</b></p></body></html>`,
    });
  };

  const cu = c.data;
  return (
    <Screen loading={c.loading} onRefresh={isNew ? undefined : () => (c.reload(), ledger.reload(), points.reload())}>
      <ErrorText text={c.error} />
      {cu ? (
        <Section title="Account">
          <KV label="Owes" value={m(cu.balance)} strong />
          <KV label="Credit limit" value={cu.creditLimit ? m(cu.creditLimit) : "No credit"} />
          <KV label="Points" value={String(cu.points)} />
          <Row style={{ flexWrap: "wrap" }}>
            <Button title="Print statement" variant="secondary" onPress={() => void statement()} />
            {admin && cu.balance > 0 ? (
              <Button
                title="Send reminder"
                variant="secondary"
                onPress={() =>
                  void api.sendDuesReminder(bid, id).then(
                    (r) => Alert.alert(r.status === "sent" ? "Reminder sent" : "Not sent", r.status === "sent" ? r.recipient : r.error),
                    (e) => showError(e),
                  )
                }
              />
            ) : null}
          </Row>
        </Section>
      ) : null}
      {cu ? (
        <Section title={`Collect dues at ${store.name}`}>
          <Field label="Amount" value={pay.amount} onChangeText={(amount) => setPay({ ...pay, amount })} keyboardType="decimal-pad" />
          <Chips options={PAY_METHODS} value={pay.method as (typeof PAY_METHODS)[number]} onChange={(method) => setPay({ ...pay, method })} labels={Object.fromEntries(PAY_METHODS.map((x) => [x, methodName(x)]))} />
          <Button title="Record payment" onPress={() => void collect()} disabled={!(parseMoney(pay.amount, currency) > 0)} />
        </Section>
      ) : null}
      <Section title="Details">
        <Field label="Name" value={f.name} onChangeText={(name) => setF({ ...f, name })} />
        <Field label="Phone" value={f.phone} onChangeText={(phone) => setF({ ...f, phone })} keyboardType="phone-pad" />
        <Field label="Email" value={f.email} onChangeText={(email) => setF({ ...f, email })} keyboardType="email-address" autoCapitalize="none" />
        <Field label={business?.taxIdLabel || "Tax ID"} hint="Business customers: makes the invoice B2B" value={f.taxId} onChangeText={(taxId) => setF({ ...f, taxId })} autoCapitalize="characters" />
        <Field label="Region / state code" value={f.region} onChangeText={(region) => setF({ ...f, region })} />
        <Field label="Address" value={f.address} onChangeText={(address) => setF({ ...f, address })} />
        {admin ? <Field label="Credit limit" value={f.creditLimit} onChangeText={(creditLimit) => setF({ ...f, creditLimit })} keyboardType="decimal-pad" /> : null}
        <Field label="Birthday" hint="YYYY-MM-DD, for birthday offers" value={f.birthday} onChangeText={(birthday) => setF({ ...f, birthday })} keyboardType="numbers-and-punctuation" />
        <SwitchRow label="Agrees to bills and reminders by WhatsApp/SMS" value={f.messageOptIn} onChange={(messageOptIn) => setF({ ...f, messageOptIn })} />
        <SwitchRow label="Agrees to offers by WhatsApp/SMS" value={f.marketingOptIn} onChange={(marketingOptIn) => setF({ ...f, marketingOptIn })} />
        <ErrorText text={err} />
        <Button title="Save" onPress={() => void save()} loading={busy} disabled={!f.name.trim()} />
      </Section>
      {cu ? (
        <Section title="Statement">
          {(ledger.data ?? []).map((e) => (
            <KV key={e.id} label={`${formatDateTime(e.createdAt)} · ${e.kind}${e.method ? ` (${methodName(e.method)})` : ""} ${e.refNo}`} value={`${m(e.amount)} → ${m(e.balance)}`} />
          ))}
          {ledger.data?.length === 0 ? <Muted>No entries yet.</Muted> : null}
        </Section>
      ) : null}
      {points.data && points.data.entries.length > 0 ? (
        <Section title={`Points: ${points.data.points}`}>
          {points.data.entries.map((e) => (
            <KV key={e.id} label={`${formatDateTime(e.createdAt)} · ${e.kind} ${e.refNo}`} value={e.points > 0 ? `+${e.points}` : String(e.points)} />
          ))}
        </Section>
      ) : null}
      <Text style={s.muted}> </Text>
    </Screen>
  );
}
