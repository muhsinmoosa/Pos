import { useState } from "react";
import { Alert, Text } from "react-native";
import * as Print from "expo-print";
import type { ShiftReport } from "@pos/api-client";
import { parseMoney } from "@pos/api-client";
import { api } from "../../src/api";
import { isApprovalCancelled, useApproval } from "../../src/approval";
import { ErrorText, KV, ListRow, methodName, Screen, Section, useLoad, useMoney } from "../../src/core";
import { errorMessage } from "../../src/errors";
import { formatDateTime } from "../../src/format";
import { hasRole } from "../../src/roles";
import { useStore } from "../../src/session";
import { Button, Chips, Field, Muted } from "../../src/ui";

/** The caller's shift here: open with a float, X report, cash in/out (manager PIN for out), close with a count. */
export default function ShiftScreen() {
  const { store, roles } = useStore();
  const { m, currency } = useMoney();
  const approve = useApproval();
  const cur = useLoad(() => api.currentShift(store.id), [store.id]);
  const past = useLoad(() => api.shifts(store.id, { limit: 30 }), [store.id]);
  const [float, setFloat] = useState("");
  const [cash, setCash] = useState({ kind: "pay_in" as "pay_in" | "pay_out", amount: "", note: "" });
  const [counted, setCounted] = useState("");
  const [shown, setShown] = useState<ShiftReport | null>(null);
  const [err, setErr] = useState("");
  const reload = () => (cur.reload(), past.reload());
  const act = async (f: () => Promise<unknown>) => {
    setErr("");
    try {
      await f();
      reload();
    } catch (e) {
      if (!isApprovalCancelled(e)) setErr(errorMessage(e));
    }
  };
  const sh = cur.data;
  return (
    <Screen loading={cur.loading} onRefresh={reload}>
      <ErrorText text={cur.error || err} />
      {cur.data === null && !cur.loading ? (
        <Section title="Open a shift">
          <Field label="Cash in the drawer (float)" value={float} onChangeText={setFloat} keyboardType="decimal-pad" />
          <Button title="Open shift" onPress={() => void act(() => api.openShift(store.id, { openingFloat: parseMoney(float || "0", currency) || 0 }))} />
        </Section>
      ) : null}
      {sh ? (
        <>
          <Section title={`X report · ${sh.register}`}>
            <Figures r={sh} />
            <Button title="Print" variant="secondary" onPress={() => void printShift(sh, store.name, m)} />
          </Section>
          <Section title="Cash in / out">
            <Chips options={["pay_in", "pay_out"] as const} value={cash.kind} onChange={(kind) => setCash({ ...cash, kind })} labels={{ pay_in: "Pay in", pay_out: "Pay out" }} />
            <Field label="Amount" value={cash.amount} onChangeText={(amount) => setCash({ ...cash, amount })} keyboardType="decimal-pad" />
            <Field label="What for" value={cash.note} onChangeText={(note) => setCash({ ...cash, note })} />
            {cash.kind === "pay_out" && !hasRole(roles, "manager") ? <Muted>A manager approves pay-outs with their PIN.</Muted> : null}
            <Button
              title="Record"
              disabled={!(parseMoney(cash.amount, currency) > 0) || !cash.note.trim()}
              onPress={() =>
                void act(async () => {
                  const amount = parseMoney(cash.amount, currency);
                  await approve((pin) => api.moveCash(store.id, sh.id, { kind: cash.kind, amount, note: cash.note, approvalPin: pin }), "Taking cash out");
                  setCash({ ...cash, amount: "", note: "" });
                })
              }
            />
          </Section>
          <Section title="Close the shift">
            <Field label={`Counted cash (expected ${m(sh.cashExpected)})`} value={counted} onChangeText={setCounted} keyboardType="decimal-pad" />
            <Button
              title="Close shift"
              variant="danger"
              disabled={counted === ""}
              onPress={() =>
                Alert.alert("Close this shift?", undefined, [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Close",
                    style: "destructive",
                    onPress: () =>
                      void act(async () => {
                        setShown(await api.closeShift(store.id, sh.id, { countedCash: parseMoney(counted, currency) || 0 }));
                        setCounted("");
                      }),
                  },
                ])
              }
            />
          </Section>
        </>
      ) : null}
      {shown ? (
        <Section title={`${shown.closedAt ? "Z" : "X"} report · ${shown.openedByName}`}>
          <Figures r={shown} />
          <Button title="Print" variant="secondary" onPress={() => void printShift(shown, store.name, m)} />
          <Button title="Hide" variant="ghost" onPress={() => setShown(null)} />
        </Section>
      ) : null}
      <Section title={hasRole(roles, "manager") ? "All shifts here" : "Your shifts"}>
        {(past.data ?? []).map((p) => (
          <ListRow
            key={p.id}
            title={`${formatDateTime(p.openedAt)} · ${p.openedByName}`}
            sub={p.closedAt ? `Closed ${formatDateTime(p.closedAt)}` : "Open"}
            right={p.countedCash != null ? m(p.countedCash) : undefined}
            onPress={() => void api.shiftReport(store.id, p.id).then(setShown, (e) => setErr(errorMessage(e)))}
          />
        ))}
      </Section>
      <Text> </Text>
    </Screen>
  );
}

function rows(r: ShiftReport): [string, number][] {
  return [
    ["Opening float", r.openingFloat],
    ["Sales", r.sales],
    ["Refunds", r.refunds],
    ["Dues collected", r.dues],
    ["Vouchers sold", r.vouchers ?? 0],
    ["Pay-ins", r.payIns],
    ["Pay-outs", r.payOuts],
  ];
}

function Figures({ r }: { r: ShiftReport }) {
  const { m } = useMoney();
  return (
    <>
      {rows(r).map(([k, v]) => (
        <KV key={k} label={k} value={m(v)} />
      ))}
      {r.byMethod.map((b) => (
        <KV key={b.method} label={`${methodName(b.method)} (${b.count})`} value={m(b.amount)} />
      ))}
      <KV label="Cash expected" value={m(r.cashExpected)} strong />
      {r.countedCash != null ? <KV label="Counted" value={m(r.countedCash)} strong /> : null}
      {r.difference != null ? <KV label={r.difference < 0 ? "Short" : r.difference > 0 ? "Over" : "Balanced"} value={m(r.difference)} strong /> : null}
    </>
  );
}

function printShift(r: ShiftReport, storeName: string, m: (v: number) => string) {
  const lines = [...rows(r), ["Cash expected", r.cashExpected] as [string, number]]
    .map(([k, v]) => `<tr><td>${k}</td><td align="right">${m(v)}</td></tr>`)
    .join("");
  return Print.printAsync({
    html: `<html><body style="font-family:monospace;width:72mm"><h3>${r.closedAt ? "Z" : "X"} report</h3><div>${storeName} · ${r.register} · ${r.openedByName}</div>
<table width="100%">${lines}${r.countedCash != null ? `<tr><td>Counted</td><td align="right">${m(r.countedCash)}</td></tr>` : ""}${r.difference != null ? `<tr><td><b>Difference</b></td><td align="right"><b>${m(r.difference)}</b></td></tr>` : ""}</table></body></html>`,
  });
}
