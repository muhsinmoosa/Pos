import { useState } from "react";
import { Modal, Text, View } from "react-native";
import type { Supplier } from "@pos/api-client";
import { parseMoney } from "@pos/api-client";
import { api } from "../../src/api";
import { ErrorText, KV, ListRow, methodName, PAY_METHODS, Screen, Section, useLoad, useMoney } from "../../src/core";
import { errorMessage } from "../../src/errors";
import { formatDateTime } from "../../src/format";
import { isBusinessAdmin } from "../../src/roles";
import { useStore } from "../../src/session";
import { Button, Chips, Field, Row, SwitchRow, s } from "../../src/ui";
import { colors, space } from "../../src/theme";

/** Suppliers: what the business owes, their ledger, paying them; and adding one. */
export default function Suppliers() {
  const { business } = useStore();
  const bid = business!.id;
  const { m } = useMoney();
  const list = useLoad(() => api.suppliers(bid, { limit: 200 }), [bid]);
  const [open, setOpen] = useState<Supplier | null>(null);
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const add = () =>
    api.createSupplier(bid, { name: name.trim() }).then(
      () => (setName(""), list.reload()),
      (e) => setErr(errorMessage(e)),
    );
  return (
    <Screen loading={list.loading} onRefresh={list.reload}>
      <ErrorText text={list.error || err} />
      <Row style={{ alignItems: "flex-end" }}>
        <View style={{ flex: 1 }}>
          <Field label="New supplier" value={name} onChangeText={setName} />
        </View>
        <Button title="Add" onPress={() => void add()} disabled={!name.trim()} style={{ marginBottom: space.md }} />
      </Row>
      {list.data?.items.map((sp) => <ListRow key={sp.id} title={sp.name} sub={sp.phone} right={m(sp.balance)} onPress={() => setOpen(sp)} />)}
      {open ? <SupplierSheet supplier={open} onClose={() => (setOpen(null), list.reload())} /> : null}
    </Screen>
  );
}

function SupplierSheet({ supplier, onClose }: { supplier: Supplier; onClose: () => void }) {
  const { business, store, roles } = useStore();
  const bid = business!.id;
  const { m, currency } = useMoney();
  const [sp, setSp] = useState(supplier);
  const ledger = useLoad(() => api.supplierLedger(bid, supplier.id, { limit: 100 }), [bid, supplier.id]);
  const [p, setP] = useState({ amount: "", method: "cash", refNo: "", fromStore: true });
  const [err, setErr] = useState("");
  const pay = async () => {
    setErr("");
    try {
      setSp(await api.paySupplier(bid, sp.id, { storeId: p.fromStore ? store.id : undefined, amount: parseMoney(p.amount, currency), method: p.method, refNo: p.refNo }));
      setP({ ...p, amount: "", refNo: "" });
      ledger.reload();
    } catch (e) {
      setErr(errorMessage(e));
    }
  };
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[s.screen, { padding: space.lg, gap: space.md }]}>
        <Row style={{ justifyContent: "space-between" }}>
          <Text style={s.h2}>{sp.name}</Text>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </Row>
        <KV label="We owe" value={m(sp.balance)} strong />
        <Section title="Pay">
          <Field label="Amount" value={p.amount} onChangeText={(amount) => setP({ ...p, amount })} keyboardType="decimal-pad" />
          <Chips options={PAY_METHODS} value={p.method as (typeof PAY_METHODS)[number]} onChange={(method) => setP({ ...p, method })} labels={Object.fromEntries(PAY_METHODS.map((x) => [x, methodName(x)]))} />
          <Field label="Their bill / cheque no." value={p.refNo} onChangeText={(refNo) => setP({ ...p, refNo })} />
          {isBusinessAdmin(roles) ? <SwitchRow label={`From ${store.name}'s till`} value={p.fromStore} onChange={(fromStore) => setP({ ...p, fromStore })} /> : null}
          {err ? <Text style={{ color: colors.danger }}>{err}</Text> : null}
          <Button title="Record payment" onPress={() => void pay()} disabled={!(parseMoney(p.amount, currency) > 0)} />
        </Section>
        {(ledger.data ?? []).map((e) => (
          <KV key={e.id} label={`${formatDateTime(e.createdAt)} · ${e.kind} ${e.refNo}`} value={`${m(e.amount)} → ${m(e.balance)}`} />
        ))}
      </View>
    </Modal>
  );
}
