import { useCallback, useEffect, useState } from "react";
import { RefreshControl, ScrollView, Text, View } from "react-native";
import type { RetailDailyReport, RetailPaymentMethod } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatMoney, formatQty, localDate, shiftDate } from "../../../format";
import { errorMessage } from "../../../errors";
import { paymentLabel } from "../receipt";
import { Button, Card, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

export function ReportsScreen() {
  const { store, currency } = useStore();
  const [date, setDate] = useState(localDate());
  const [report, setReport] = useState<RetailDailyReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const m = (n: number) => formatMoney(n, currency);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setReport(await api.retail.dailyReport(store.id, date));
    } catch (e) {
      setReport(null);
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [store.id, date]);
  useEffect(() => {
    load();
  }, [load]);

  const today = localDate();
  const tile = (label: string, value: string, color?: string) => (
    <Card style={{ flexGrow: 1, flexBasis: 150, gap: 4 }}>
      <Muted>{label}</Muted>
      <Text style={[s.h2, { fontSize: 22 }, color ? { color } : null]}>{value}</Text>
    </Card>
  );

  return (
    <ScrollView style={s.screen} contentContainerStyle={s.content} refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}>
      <Row style={{ justifyContent: "space-between" }}>
        <Button title="‹ Prev" variant="secondary" onPress={() => setDate(shiftDate(date, -1))} />
        <Text style={s.h2}>{date === today ? `Today · ${date}` : date}</Text>
        <Button title="Next ›" variant="secondary" disabled={date >= today} onPress={() => setDate(shiftDate(date, 1))} />
      </Row>
      {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
      {report ? (
        <>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
            {tile("Net sales", m(report.net), colors.primary)}
            {tile("Sales", String(report.salesCount))}
            {tile("Items sold", formatQty(report.itemsSold))}
            {tile("Gross total", m(report.total))}
            {tile("Discounts", m(report.discount))}
            {tile("Tax", m(report.tax))}
            {tile("Refunds", m(report.refunds), report.refunds ? colors.danger : undefined)}
            {tile("Avg. sale", report.salesCount ? m(Math.round(report.total / report.salesCount)) : "—")}
          </View>
          <Card style={{ gap: space.sm }}>
            <H2>By payment method</H2>
            {(Object.keys(report.byMethod) as RetailPaymentMethod[]).map((k) => (
              <Row key={k} style={{ justifyContent: "space-between" }}>
                <Text style={s.body}>{paymentLabel(k)}</Text>
                <Text style={s.body}>{m(report.byMethod[k] ?? 0)}</Text>
              </Row>
            ))}
            {report.byMethod.account || report.byMethod.exchange ? (
              <Muted>On account is owed by customers (not taken in); exchange credit was paid with returned items.</Muted>
            ) : null}
          </Card>
          <Card style={{ gap: space.sm }}>
            <H2>Top products</H2>
            {report.topProducts.length ? (
              report.topProducts.map((p, i) => (
                <Row key={p.productId} style={{ justifyContent: "space-between" }}>
                  <Text style={[s.body, { flex: 1 }]} numberOfLines={1}>
                    {i + 1}. {p.name}
                  </Text>
                  <Muted>{formatQty(p.quantity)}</Muted>
                  <Text style={[s.body, { minWidth: 90, textAlign: "right" }]}>{m(p.total)}</Text>
                </Row>
              ))
            ) : (
              <Muted>No sales on this day.</Muted>
            )}
          </Card>
        </>
      ) : null}
    </ScrollView>
  );
}
