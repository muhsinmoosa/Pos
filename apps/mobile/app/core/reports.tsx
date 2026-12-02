import { useState } from "react";
import { Text } from "react-native";
import { api } from "../../src/api";
import { ErrorText, KV, methodName, Screen, Section, Stat, useLoad, useMoney } from "../../src/core";
import { formatPercentBps } from "../../src/format";
import { PERIODS, periodName, periodRange, type Period } from "../../src/reportRange";
import { isBusinessAdmin } from "../../src/roles";
import { useStore } from "../../src/session";
import { Chips, Muted } from "../../src/ui";
import { View } from "react-native";
import { space } from "../../src/theme";

/** Sales and tax over a period, for this location or all of them. Files (CSV, Tally, GSTR-1) are on the desktop. */
export default function Reports() {
  const { business, store, roles } = useStore();
  const bid = business!.id;
  const admin = isBusinessAdmin(roles);
  const [period, setPeriod] = useState<Period>("today");
  const [scope, setScope] = useState<"all" | "here">(admin ? "all" : "here");
  const range = { ...periodRange(period), storeId: scope === "here" ? store.id : undefined };
  const sales = useLoad(() => api.salesReport(bid, range), [bid, period, scope]);
  const taxR = useLoad(() => api.taxReport(bid, range), [bid, period, scope]);
  const { m } = useMoney();
  const d = sales.data;
  const t = taxR.data;
  return (
    <Screen loading={sales.loading} onRefresh={() => (sales.reload(), taxR.reload())}>
      <Chips options={PERIODS} value={period} onChange={setPeriod} labels={periodName} />
      {admin ? <Chips options={["all", "here"] as const} value={scope} onChange={setScope} labels={{ all: "All locations", here: store.name }} /> : null}
      <ErrorText text={sales.error || taxR.error} />
      {d ? (
        <>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
            <Stat label="Net sales" value={m(d.net)} sub={`${d.invoices} bills · ${d.creditNotes} returns`} />
            <Stat label="Tax" value={m(d.tax)} />
            <Stat label="Average bill" value={m(d.averageBill)} />
            {d.cost > 0 ? <Stat label="Margin" value={m(d.taxable - d.cost)} /> : null}
          </View>
          <Section title="Payments">
            {d.byPayment.map((b) => (
              <KV key={b.key} label={methodName(b.key)} value={m(b.total)} />
            ))}
          </Section>
          <Section title="By channel">
            {d.byChannel.map((b) => (
              <KV key={b.key} label={b.key} value={m(b.total)} />
            ))}
          </Section>
          <Section title="By staff">
            {d.byStaff.map((b) => (
              <KV key={b.key} label={b.name || b.key} value={m(b.total)} />
            ))}
          </Section>
          <Section title="By category">
            {d.byCategory.map((b) => (
              <KV key={b.key} label={b.name || b.key} value={m(b.total)} />
            ))}
          </Section>
          <Section title="Top items">
            {d.topItems.slice(0, 15).map((b) => (
              <KV key={b.key} label={b.name || b.key} value={m(b.total)} />
            ))}
          </Section>
        </>
      ) : null}
      {t ? (
        <Section title="Tax">
          {t.byComponent.map((c) => (
            <KV key={c.name + c.rateBps} label={`${c.name} ${formatPercentBps(c.rateBps)}`} value={m(c.amount)} />
          ))}
          <Muted>By rate</Muted>
          {t.byRate.map((r) => (
            <KV key={r.key} label={`${r.key} on ${m(r.taxable)}`} value={m(r.tax)} />
          ))}
          {t.b2b.length ? <Muted>{t.b2b.length} invoices to business customers (B2B)</Muted> : null}
        </Section>
      ) : null}
      <Text> </Text>
    </Screen>
  );
}
