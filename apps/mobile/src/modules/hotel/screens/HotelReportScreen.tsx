import { useCallback, useState } from "react";
import { Alert, RefreshControl, ScrollView, Text, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import type { HotelDailyReport, PaymentMethod } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatMoney, formatPercentBps } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Button, Card, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";
import { formatDay, methodLabel, propertyToday, shiftDate } from "../util";

/** Daily hotel report (occupancy, ADR, RevPAR…), night audit, and links to rooms and room types. */
export function HotelReportScreen() {
  const { store, currency } = useStore();
  const today = propertyToday(store.timezone);
  const [date, setDate] = useState(today);
  const [report, setReport] = useState<HotelDailyReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [auditing, setAuditing] = useState(false);
  const m = (n: number) => formatMoney(n, currency);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setReport(await api.hotel.dailyReport(store.id, date));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRefreshing(false);
    }
  }, [store.id, date]);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const audit = () =>
    Alert.alert("Run night audit?", `Posts tonight's room charge (${formatDay(today)}) to every in-house stay. Safe to repeat.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Run",
        onPress: async () => {
          setAuditing(true);
          try {
            const r = await api.hotel.nightAudit(store.id);
            Alert.alert(
              "Night audit done",
              `Night of ${formatDay(r.night)}: ${r.posted} room charge${r.posted === 1 ? "" : "s"} posted.` +
                (r.pendingArrivals ? `\n${r.pendingArrivals} arrival${r.pendingArrivals === 1 ? "" : "s"} not checked in yet.` : ""),
            );
            load();
          } catch (e) {
            showError(e, "Night audit failed");
          } finally {
            setAuditing(false);
          }
        },
      },
    ]);

  return (
    <ScrollView
      style={s.screen}
      contentContainerStyle={[s.content, { maxWidth: 720, width: "100%", alignSelf: "center" }]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={load} />}
    >
      <Row style={{ justifyContent: "space-between" }}>
        <Button title="‹" variant="secondary" onPress={() => setDate(shiftDate(date, -1))} style={{ minWidth: 56 }} />
        <Text style={s.h2}>{date === today ? `Today · ${formatDay(date)}` : formatDay(date)}</Text>
        <Button title="›" variant="secondary" onPress={() => setDate(shiftDate(date, 1))} disabled={date >= today} style={{ minWidth: 56 }} />
      </Row>
      {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
      {report ? (
        <>
          {report.pendingAudits > 0 ? (
            <Card style={{ backgroundColor: colors.warningBg, borderColor: "#FCD34D" }}>
              <Text style={[s.body, { color: colors.warning }]}>
                {report.pendingAudits} in-house stay{report.pendingAudits === 1 ? "" : "s"} still need tonight's room charge. Run the night audit.
              </Text>
            </Card>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
            <Stat label="Occupancy" value={formatPercentBps(report.occupancyBps)} sub={`${report.occupied} of ${report.rooms} rooms`} />
            <Stat label="ADR" value={m(report.adr)} sub="Average daily rate" />
            <Stat label="RevPAR" value={m(report.revpar)} sub="Revenue per available room" />
            <Stat label="Room revenue" value={m(report.roomRevenue)} sub={report.otherCharges ? `+ ${m(report.otherCharges)} other` : undefined} />
            <Stat label="Arrivals" value={String(report.arrivals)} sub={report.noShows ? `${report.noShows} no-show${report.noShows === 1 ? "" : "s"}` : undefined} />
            <Stat label="Departures" value={String(report.departures)} />
          </View>
          <Card style={{ gap: space.xs }}>
            <H2>Payments</H2>
            {(Object.keys(report.payments) as PaymentMethod[]).filter((k) => report.payments[k]).length === 0 ? <Muted>None.</Muted> : null}
            {(Object.keys(report.payments) as PaymentMethod[])
              .filter((k) => report.payments[k])
              .map((k) => (
                <Row key={k} style={{ justifyContent: "space-between" }}>
                  <Text style={s.body}>{methodLabel[k] ?? k}</Text>
                  <Text style={s.body}>{m(report.payments[k])}</Text>
                </Row>
              ))}
          </Card>
        </>
      ) : null}
      <Button title="Night audit" big onPress={audit} loading={auditing} />
      <Row style={{ gap: space.sm }}>
        <Button title="Rooms" variant="secondary" style={{ flex: 1 }} onPress={() => router.push("/hotel/rooms")} />
        <Button title="Room types" variant="secondary" style={{ flex: 1 }} onPress={() => router.push("/hotel/room-types")} />
      </Row>
    </ScrollView>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card style={{ flexGrow: 1, flexBasis: 150, gap: 2 }}>
      <Muted>{label}</Muted>
      <Text style={{ fontSize: 24, fontWeight: "800", color: colors.text }}>{value}</Text>
      {sub ? <Muted>{sub}</Muted> : null}
    </Card>
  );
}
