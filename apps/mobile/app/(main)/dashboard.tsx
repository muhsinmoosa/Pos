import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { router } from "expo-router";
import type { SalesReport } from "@pos/api-client";
import { api } from "../../src/api";
import { ErrorText, KV, Screen, Section, Stat, useLoad, useMoney } from "../../src/core";
import { periodRange } from "../../src/reportRange";
import { isBusinessAdmin } from "../../src/roles";
import { useStore } from "../../src/session";
import { Button, Chips, Muted, Row } from "../../src/ui";
import { colors, space } from "../../src/theme";

/** Owner dashboard: today and this week, from the same reports as the desktop, refreshed every minute. */
export default function Dashboard() {
  const { business, store, roles } = useStore();
  const bid = business!.id;
  const admin = isBusinessAdmin(roles);
  const [scope, setScope] = useState<"all" | "here">(admin ? "all" : "here");
  const storeId = scope === "here" ? store.id : undefined;
  const { m } = useMoney();
  const today = useLoad(() => api.salesReport(bid, { ...periodRange("today"), storeId }), [bid, storeId]);
  const week = useLoad(() => api.salesReport(bid, { ...periodRange("week"), storeId }), [bid, storeId]);
  useEffect(() => {
    const t = setInterval(() => (today.reload(), week.reload()), 60_000);
    return () => clearInterval(t);
  }, [today.reload, week.reload]);
  const t = today.data;
  const w = week.data;
  return (
    <Screen loading={today.loading} onRefresh={() => (today.reload(), week.reload())}>
      {admin ? <Chips options={["all", "here"] as const} value={scope} onChange={setScope} labels={{ all: "All locations", here: store.name }} /> : null}
      <ErrorText text={today.error || week.error} />
      {t ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
          <Stat label="Today" value={m(t.net)} sub={`${t.invoices} bills · avg ${m(t.averageBill)}`} />
          <Stat label="This week" value={w ? m(w.net) : "…"} sub={w ? `${w.invoices} bills` : undefined} />
          <Stat label="Tax today" value={m(t.tax)} />
          <Stat label="Returns today" value={m(t.returns)} sub={`${t.creditNotes} returns`} />
        </View>
      ) : null}
      {w ? <WeekBars r={w} /> : null}
      {t && t.byPayment.length ? (
        <Section title="Payments today">
          {t.byPayment.map((b) => (
            <KV key={b.key} label={b.key} value={m(b.total)} />
          ))}
        </Section>
      ) : null}
      {admin && t && t.byStore.length > 1 ? (
        <Section title="By location today">
          {t.byStore.map((b) => (
            <KV key={b.key} label={b.name || b.key} value={m(b.total)} />
          ))}
        </Section>
      ) : null}
      {t && t.topItems.length ? (
        <Section title="Top items today">
          {t.topItems.slice(0, 8).map((b) => (
            <KV key={b.key} label={b.name || b.key} value={m(b.total)} />
          ))}
        </Section>
      ) : null}
      <Row style={{ flexWrap: "wrap" }}>
        <Button title="Reports" variant="secondary" onPress={() => router.push("/core/reports")} />
        <Button title="Shift" variant="secondary" onPress={() => router.push("/core/shift")} />
        <Button title="Customers" variant="secondary" onPress={() => router.push("/core/customers")} />
      </Row>
    </Screen>
  );
}

/** Net sales per day this week, as simple bars (the figures are in the label of each). */
function WeekBars({ r }: { r: SalesReport }) {
  const { m } = useMoney();
  const max = Math.max(1, ...r.byDay.map((d) => d.total));
  if (r.byDay.length === 0) return <Muted>No sales yet this week.</Muted>;
  return (
    <Section title="This week by day">
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 6, height: 120 }}>
        {r.byDay.map((d) => (
          <View key={d.key} style={{ flex: 1, alignItems: "center", gap: 4 }} accessibilityLabel={`${d.key}: ${m(d.total)}`}>
            <View style={{ width: "70%", height: Math.max(2, (d.total / max) * 96), backgroundColor: colors.primary, borderTopLeftRadius: 4, borderTopRightRadius: 4 }} />
            <Text style={{ fontSize: 11, color: colors.muted }}>{d.key.slice(8)}</Text>
          </View>
        ))}
      </View>
    </Section>
  );
}
