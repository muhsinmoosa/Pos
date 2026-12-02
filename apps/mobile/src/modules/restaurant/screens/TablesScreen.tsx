// Tables: the waiter's main screen. Every table by area with its running order (free / running / billed), pull to
// refresh and a refresh every 10 s. Tap a free table → guests → new order; a busy one → its order. Badges for unsent
// items, ready tickets, guest (QR) orders and split checks. Orders opened offline queue in ../outbox.ts.
// Tablets: the floor on the left, the selected order on the right.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { router } from "expo-router";
import * as Crypto from "expo-crypto";
import { ApiError, type FloorTable } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { errorMessage, isTransient, showError } from "../../../errors";
import { formatMoney } from "../../../format";
import { Badge, Button, Center, Empty, H2, Loading, Muted, Row, s } from "../../../ui";
import { colors, radius, space } from "../../../theme";
import { CoversPicker, CustomerSheet, OutboxNotice } from "../components";
import { enqueue, onRestaurantSynced, startRestaurantOutbox, useRestaurantOutbox } from "../outbox";
import { OrderView } from "../OrderView";
import { ageLabel, minutesSince, useNow, usePolling } from "../util";

const TWO_PANE = 900;
const TILE = 112;

const tone = {
  free: { bg: colors.successBg, border: "#86EFAC", fg: colors.success, label: "Free" },
  open: { bg: "#FFF7ED", border: "#FDBA74", fg: "#C2410C", label: "Running" },
  billed: { bg: "#EFF6FF", border: "#93C5FD", fg: "#1D4ED8", label: "Billed" },
};

export function TablesScreen() {
  const { store, currency } = useStore();
  const sid = store.id;
  const { width } = useWindowDimensions();
  const twoPane = width >= TWO_PANE;
  const now = useNow(30000);

  const [floor, setFloor] = useState<FloorTable[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [coversFor, setCoversFor] = useState<FloorTable["table"] | null>(null);
  const [customerFor, setCustomerFor] = useState<"takeaway" | "delivery" | null>(null);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setFloor(await api.restaurant.floor(sid));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sid]);
  const refresh = usePolling(load, 10000);
  useEffect(() => startRestaurantOutbox(), []);
  // Tables with an order opened offline (the server doesn't know yet): table id → order id.
  const outbox = useRestaurantOutbox(sid);
  const offlineOrders = useMemo(() => {
    const out = new Map<string, string>();
    for (const e of outbox) if (e.action.kind === "createOrder" && e.action.order.tableId) out.set(e.action.order.tableId, e.action.order.id);
    return out;
  }, [outbox]);
  // Queued actions reached the server: the floor changed.
  useEffect(() => onRestaurantSynced(() => refresh()), [refresh]);

  const openOrder = (id: string) => {
    if (twoPane) setSelected(id);
    else router.push(`/restaurant-order/${id}`);
  };

  const create = async (input: Parameters<typeof api.restaurant.createOrder>[1], table: FloorTable["table"] | null = null) => {
    setCreating(true);
    // A client id: sending it again (a retry, or the offline queue) returns the same order.
    const order = { ...input, id: Crypto.randomUUID() };
    try {
      const o = await api.restaurant.createOrder(sid, order);
      setCoversFor(null);
      setCustomerFor(null);
      load();
      openOrder(o.id);
    } catch (e) {
      if (isTransient(e)) {
        // Offline: open it on the device; it is created when the queue reaches the server.
        await enqueue(sid, { kind: "createOrder", order, table });
        setCoversFor(null);
        setCustomerFor(null);
        openOrder(order.id);
      } else if (e instanceof ApiError && e.status === 409) {
        setCoversFor(null);
        Alert.alert("Table taken", "Someone just opened an order on this table.");
        load();
      } else showError(e, "Could not open the order");
    } finally {
      setCreating(false);
    }
  };

  const areas = useMemo(() => {
    const out = new Map<string, FloorTable[]>();
    for (const t of floor ?? []) {
      if (!t.table.active) continue;
      const a = t.table.area || "Tables";
      out.set(a, [...(out.get(a) ?? []), t]);
    }
    return [...out.entries()];
  }, [floor]);

  const counts = useMemo(() => {
    const c = { free: 0, open: 0, billed: 0 };
    for (const t of floor ?? []) if (t.table.active) c[t.order ? (t.order.status === "billed" ? "billed" : "open") : "free"]++;
    return c;
  }, [floor]);

  const listWidth = twoPane ? width * 0.42 : width;
  const cols = Math.max(2, Math.floor((listWidth - space.lg * 2 + space.sm) / (TILE + space.sm)));
  const tileW = (listWidth - space.lg * 2 - space.sm * (cols - 1)) / cols;

  const tile = (t: FloorTable) => {
    const o = t.order;
    const k = o ? (o.status === "billed" ? tone.billed : tone.open) : tone.free;
    const offline = !o ? offlineOrders.get(t.table.id) : undefined;
    const isSel = (o && o.id === selected) || (offline && offline === selected);
    return (
      <Pressable
        key={t.table.id}
        accessibilityLabel={`${t.table.name}, ${k.label}`}
        onPress={() => (o ? openOrder(o.id) : offline ? openOrder(offline) : setCoversFor(t.table))}
        style={({ pressed }) => [
          st.tile,
          { width: tileW, backgroundColor: k.bg, borderColor: isSel ? colors.primary : k.border },
          isSel && { borderWidth: 3 },
          pressed && { opacity: 0.7 },
        ]}
      >
        <Row style={{ justifyContent: "space-between" }}>
          <Text style={st.tableName} numberOfLines={1}>
            {t.table.name}
          </Text>
          <Text style={{ color: k.fg, fontSize: 12, fontWeight: "700" }}>{o ? `${o.covers} pax` : `${t.table.seats} seats`}</Text>
        </Row>
        {o ? (
          <>
            <Text style={[st.total, { color: k.fg }]}>{formatMoney(o.total, currency)}</Text>
            <Muted>
              {ageLabel(minutesSince(o.openedAt, now))}
              {o.waiterName ? ` · ${o.waiterName.split(" ")[0]}` : ""}
            </Muted>
            <View style={st.badges}>
              {o.status === "billed" ? <Badge text="Billed" /> : null}
              {o.unsent ? <Badge text={`${o.unsent} to send`} tone="warning" /> : null}
              {o.readyKots ? <Badge text={`${o.readyKots} ready`} tone="success" /> : null}
              {o.guestLines > 0 ? <Badge text="Guest order" tone="danger" /> : null}
              {o.checks ? <Badge text={`${o.checks} check${o.checks === 1 ? "" : "s"}`} /> : null}
            </View>
          </>
        ) : offline ? (
          <View style={st.badges}>
            <Badge text="Not synced" tone="warning" />
          </View>
        ) : (
          <Text style={{ color: k.fg, fontWeight: "600", marginTop: space.sm }}>Free</Text>
        )}
      </Pressable>
    );
  };

  const list = (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={[s.content, { paddingBottom: space.xl * 2 }]}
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
    >
      <Row style={{ flexWrap: "wrap" }}>
        <Button title="+ Takeaway" variant="secondary" onPress={() => setCustomerFor("takeaway")} style={{ flex: 1 }} />
        <Button title="+ Delivery" variant="secondary" onPress={() => setCustomerFor("delivery")} style={{ flex: 1 }} />
      </Row>
      <OutboxNotice storeId={sid} />
      {floor ? (
        <Muted>
          {counts.free} free · {counts.open} running · {counts.billed} billed
        </Muted>
      ) : null}
      {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
      {!floor && !error ? <Loading /> : null}
      {floor && areas.length === 0 ? <Empty text="No tables yet. An owner can add tables on the desktop app; takeaway and delivery work without them." /> : null}
      {areas.map(([area, tables]) => (
        <View key={area} style={{ gap: space.sm }}>
          <H2>{area}</H2>
          <View style={st.grid}>{tables.map(tile)}</View>
        </View>
      ))}
    </ScrollView>
  );

  return (
    <View style={[s.screen, twoPane && { flexDirection: "row" }]}>
      <View style={twoPane ? { width: listWidth, borderRightWidth: StyleSheet.hairlineWidth, borderColor: colors.border } : { flex: 1 }}>{list}</View>
      {twoPane ? (
        <View style={{ flex: 1 }}>
          {selected ? (
            <OrderView
              key={selected}
              orderId={selected}
              onClosed={() => {
                setSelected(null);
                refresh();
              }}
              onChanged={() => refresh()}
              onOpenOrder={setSelected}
            />
          ) : (
            <Center>
              <Muted>Choose a table, or start a takeaway or delivery.</Muted>
            </Center>
          )}
        </View>
      ) : null}
      <CoversPicker table={coversFor} busy={creating} onClose={() => setCoversFor(null)} onPick={(covers) => coversFor && create({ type: "dine_in", tableId: coversFor.id, covers }, coversFor)} />
      <CustomerSheet
        type={customerFor}
        busy={creating}
        onClose={() => setCustomerFor(null)}
        onSubmit={(c) =>
          customerFor &&
          create({
            type: customerFor,
            customer: { ...(c.name ? { name: c.name } : {}), ...(c.phone ? { phone: c.phone } : {}), ...(c.address ? { address: c.address } : {}) },
          })
        }
      />
    </View>
  );
}

const st = StyleSheet.create({
  grid: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  tile: { minHeight: TILE, borderRadius: radius, borderWidth: 1.5, padding: space.sm, gap: 2 },
  tableName: { fontSize: 18, fontWeight: "800", color: colors.text, flexShrink: 1 },
  total: { fontSize: 17, fontWeight: "700" },
  badges: { flexDirection: "row", flexWrap: "wrap", gap: 4, marginTop: 2 },
});
