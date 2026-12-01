// Day report (managers): sales, orders, covers, average bill, by channel, payments, top dishes, food cost.
import { useCallback, useEffect, useState } from "react";
import { RefreshControl, ScrollView, Text, View } from "react-native";
import type { RestaurantDailyReport } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { errorMessage } from "../../../errors";
import { formatMoney, formatQty, localDate, shiftDate } from "../../../format";
import { Button, Card, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";
import { channelLabel, methodLabel } from "../util";

export function RestaurantReportScreen() {
  const { store, currency } = useStore();
  const [date, setDate] = useState(localDate());
  const [report, setReport] = useState<RestaurantDailyReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const m = (n: number) => formatMoney(n, currency);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setReport(await api.restaurant.dailyReport(store.id, date));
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
  const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "—");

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
            {tile("Total sales", m(report.total), colors.primary)}
            {tile("Orders", String(report.orders))}
            {tile("Covers", String(report.covers))}
            {tile("Average bill", report.orders ? m(report.averageBill) : "—")}
            {tile("Discounts", m(report.discount))}
            {tile("Tax", m(report.tax))}
            {tile("Food cost", `${m(report.foodCost)} · ${pct(report.foodCost, report.subtotal - report.discount)}`)}
            {tile("Cancelled", String(report.cancelled), report.cancelled ? colors.danger : undefined)}
            {date === today ? tile("Running now", String(report.running)) : null}
          </View>

          <Card style={{ gap: space.sm }}>
            <H2>By channel</H2>
            {report.byChannel.length ? (
              report.byChannel.map((c) => (
                <Row key={c.channel} style={{ justifyContent: "space-between" }}>
                  <Text style={[s.body, { flex: 1 }]}>{channelLabel(c.channel)}</Text>
                  <Muted>{c.orders} orders</Muted>
                  <Text style={[s.body, { minWidth: 100, textAlign: "right" }]}>{m(c.total)}</Text>
                </Row>
              ))
            ) : (
              <Muted>No orders on this day.</Muted>
            )}
          </Card>

          <Card style={{ gap: space.sm }}>
            <H2>Payments</H2>
            {(Object.keys(report.payments) as (keyof typeof report.payments)[])
              .filter((k) => report.payments[k])
              .map((k) => (
                <Row key={k} style={{ justifyContent: "space-between" }}>
                  <Text style={s.body}>{methodLabel[k] ?? k}</Text>
                  <Text style={s.body}>{m(report.payments[k] ?? 0)}</Text>
                </Row>
              ))}
            {Object.values(report.payments).every((v) => !v) ? <Muted>No payments.</Muted> : null}
          </Card>

          <Card style={{ gap: space.sm }}>
            <H2>Top dishes</H2>
            {report.topItems.length ? (
              report.topItems.map((p, i) => (
                <Row key={`${p.itemId ?? p.name}-${i}`} style={{ justifyContent: "space-between" }}>
                  <Text style={[s.body, { flex: 1 }]} numberOfLines={1}>
                    {i + 1}. {p.name}
                  </Text>
                  <Muted>{formatQty(p.quantity)}</Muted>
                  <Text style={[s.body, { minWidth: 90, textAlign: "right" }]}>{m(p.amount)}</Text>
                </Row>
              ))
            ) : (
              <Muted>Nothing sold on this day.</Muted>
            )}
          </Card>

          <Card style={{ gap: space.sm }}>
            <H2>Food cost · {m(report.foodCost)}</H2>
            <Muted>Ingredients the kitchen used (net of cancelled tickets), at current cost.</Muted>
            {report.consumption.length ? (
              [...report.consumption]
                .sort((a, b) => b.cost - a.cost)
                .map((c) => (
                  <Row key={c.ingredientId} style={{ justifyContent: "space-between" }}>
                    <Text style={[s.body, { flex: 1 }]} numberOfLines={1}>
                      {c.name}
                    </Text>
                    <Muted>{formatQty(c.quantity, c.unit)}</Muted>
                    <Text style={[s.body, { minWidth: 90, textAlign: "right" }]}>{m(c.cost)}</Text>
                  </Row>
                ))
            ) : (
              <Muted>No recipe ingredients used.</Muted>
            )}
          </Card>
        </>
      ) : null}
    </ScrollView>
  );
}
