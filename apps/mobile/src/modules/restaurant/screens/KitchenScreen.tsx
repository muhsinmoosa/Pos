// Kitchen display: active KOTs oldest first, filtered by station, with an age timer (amber after 10 min, red after
// 20). Tickets show their course, and each line its options, combo parts and seat. Big Start / Ready buttons.
// Refreshes every 5 s, keeps the screen awake and vibrates on new tickets.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, RefreshControl, StyleSheet, Text, useWindowDimensions, Vibration, View } from "react-native";
import { useKeepAwake } from "expo-keep-awake";
import type { KOT } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { hasRole } from "../../../roles";
import { errorMessage, showError } from "../../../errors";
import { formatQty } from "../../../format";
import { Badge, Button, Chips, Empty, Muted, Row, s } from "../../../ui";
import { colors, radius, space } from "../../../theme";
import { ageLabel, channelLabel, kotStatusLabel, kotTone, minutesSince, orderTypeLabel, useNow, usePolling } from "../util";

const AMBER_MIN = 10;
const RED_MIN = 20;
const ALL = "all";

export function KitchenScreen() {
  useKeepAwake();
  const { store, roles } = useStore();
  const sid = store.id;
  const { width } = useWindowDimensions();
  const cols = width >= 1200 ? 4 : width >= 900 ? 3 : width >= 600 ? 2 : 1;
  const now = useNow(10000);
  const mayServe = hasRole(roles, "waiter", "manager");

  const [station, setStation] = useState<string>(ALL);
  const [stations, setStations] = useState<string[]>([]);
  const [kots, setKots] = useState<KOT[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const seen = useRef<Set<string> | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api.restaurant.kots(sid, station === ALL ? undefined : { station });
      // Vibrate when a ticket appears that wasn't on screen before (not on the first load).
      const ids = new Set(list.map((k) => k.id));
      if (seen.current && list.some((k) => k.status === "new" && !seen.current!.has(k.id))) Vibration.vibrate([0, 400, 200, 400]);
      seen.current = ids;
      setKots(list);
      setStations((cur) => {
        const all = new Set([...cur, ...list.map((k) => k.station)]);
        return all.size === cur.length ? cur : [...all].sort();
      });
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sid, station]);
  const refresh = usePolling(load, 5000);

  const pickStation = (st: string) => {
    seen.current = null; // a different list: don't buzz for tickets that were only filtered out
    setKots(null);
    setStation(st);
  };
  // Load right away with the new filter.
  useEffect(() => {
    refresh();
  }, [load, refresh]);

  const setStatus = async (k: KOT, status: "preparing" | "ready" | "served") => {
    setBusy(k.id);
    try {
      const updated = await api.restaurant.setKOTStatus(sid, k.id, status);
      setKots((cur) => (cur ?? []).map((x) => (x.id === k.id ? updated : x)).filter((x) => x.status !== "served" && x.status !== "cancelled"));
    } catch (e) {
      showError(e, "Could not update the ticket");
      refresh();
    } finally {
      setBusy(null);
    }
  };

  const counts = useMemo(() => {
    const c = { new: 0, preparing: 0, ready: 0 };
    for (const k of kots ?? []) if (k.status in c) c[k.status as keyof typeof c]++;
    return c;
  }, [kots]);

  const card = ({ item: k }: { item: KOT }) => {
    const mins = minutesSince(k.createdAt, now);
    const late = mins >= RED_MIN ? "red" : mins >= AMBER_MIN ? "amber" : null;
    const border = late === "red" ? colors.danger : late === "amber" ? "#F59E0B" : colors.border;
    return (
      <View style={[st.card, { borderColor: border, borderWidth: late ? 3 : 1, flex: 1 / cols }]}>
        <Row style={{ justifyContent: "space-between" }}>
          <Text style={st.title} numberOfLines={1}>
            {k.tableName ?? (k.channel !== "pos" ? channelLabel(k.channel) : orderTypeLabel[k.orderType])}
          </Text>
          <Text style={[st.age, late === "red" ? { color: colors.danger } : late === "amber" ? { color: colors.warning } : null]}>{ageLabel(mins)}</Text>
        </Row>
        <Row style={{ flexWrap: "wrap" }}>
          <Muted>
            KOT {k.number} · order #{k.orderNumber} · {k.station}
          </Muted>
          {k.course ? <Badge text={`Course ${k.course}`} tone="warning" /> : null}
          <Badge text={kotStatusLabel[k.status]} tone={kotTone(k.status)} />
        </Row>
        <View style={{ gap: 4, marginVertical: space.sm }}>
          {k.lines.map((l, i) => (
            <View key={i}>
              <Text style={[st.line, l.voided && { textDecorationLine: "line-through", color: colors.muted }]}>
                {formatQty(l.quantity)} × {l.name}
                {l.seat > 0 ? <Text style={st.seat}>  · seat {l.seat}</Text> : null}
              </Text>
              {l.modifiers.length ? <Text style={st.sub}>+ {l.modifiers.map((x) => x.name).join(", ")}</Text> : null}
              {l.parts.map((p, j) => (
                <Text key={j} style={st.sub}>
                  · {formatQty(p.quantity)} × {p.name}
                </Text>
              ))}
              {l.note ? <Text style={st.note}>→ {l.note}</Text> : null}
            </View>
          ))}
        </View>
        {k.status === "new" ? (
          <Button big title="Start" loading={busy === k.id} onPress={() => setStatus(k, "preparing")} />
        ) : k.status === "preparing" ? (
          <Button big title="Ready" loading={busy === k.id} onPress={() => setStatus(k, "ready")} />
        ) : k.status === "ready" ? (
          mayServe ? (
            <Button title="Served" variant="secondary" loading={busy === k.id} onPress={() => setStatus(k, "served")} />
          ) : (
            <Muted>Waiting for pickup</Muted>
          )
        ) : null}
      </View>
    );
  };

  return (
    <View style={s.screen}>
      <FlatList
        key={cols}
        numColumns={cols}
        data={kots ?? []}
        keyExtractor={(k) => k.id}
        renderItem={card}
        columnWrapperStyle={cols > 1 ? { gap: space.md } : undefined}
        contentContainerStyle={{ padding: space.md, gap: space.md }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true);
              await load();
              setRefreshing(false);
            }}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: space.sm }}>
            {stations.length > 1 ? (
              <Chips options={[ALL, ...stations]} value={station} onChange={pickStation} labels={{ [ALL]: "All stations" }} />
            ) : null}
            <Muted>
              {counts.new} new · {counts.preparing} preparing · {counts.ready} ready
            </Muted>
            {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
          </View>
        }
        ListEmptyComponent={kots ? <Empty text="No tickets. New KOTs appear here by themselves." /> : undefined}
      />
    </View>
  );
}

const st = StyleSheet.create({
  card: { backgroundColor: colors.card, borderRadius: radius, padding: space.md, gap: space.xs },
  title: { fontSize: 22, fontWeight: "800", color: colors.text, flexShrink: 1 },
  age: { fontSize: 18, fontWeight: "700", color: colors.muted },
  line: { fontSize: 20, fontWeight: "600", color: colors.text },
  note: { fontSize: 17, color: colors.warning, fontWeight: "600", marginLeft: space.md },
  sub: { fontSize: 17, color: colors.text, marginLeft: space.md },
  seat: { fontSize: 17, fontWeight: "500", color: colors.muted },
});
