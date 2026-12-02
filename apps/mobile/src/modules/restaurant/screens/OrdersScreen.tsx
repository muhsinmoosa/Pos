// Orders: running orders (dine-in, takeaway, delivery, online) and today's closed ones; search by number,
// customer or platform ID. Refreshes every 10 s. Tablets: list left, order right.
import { useCallback, useEffect, useState } from "react";
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import { router } from "expo-router";
import type { RestaurantOrder, RestaurantOrderType } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { errorMessage } from "../../../errors";
import { formatMoney, localDate } from "../../../format";
import { Badge, Center, Chips, Empty, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";
import { OrderView } from "../OrderView";
import { ageLabel, minutesSince, onlineStatusLabel, orderStatusLabel, orderTitle, orderTypeLabel, platformColor, useNow, usePolling } from "../util";

type Show = "running" | "paid" | "cancelled";
type TypeFilter = "all" | RestaurantOrderType;
const TYPES: TypeFilter[] = ["all", "dine_in", "takeaway", "delivery", "online"];

export function OrdersScreen() {
  const { store, currency } = useStore();
  const sid = store.id;
  const { width } = useWindowDimensions();
  const twoPane = width >= 900;
  const now = useNow(30000);
  const [show, setShow] = useState<Show>("running");
  const [type, setType] = useState<TypeFilter>("all");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [orders, setOrders] = useState<RestaurantOrder[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const page = await api.restaurant.orders(sid, {
        status: show,
        type: type === "all" ? undefined : type,
        date: show === "running" ? undefined : localDate(),
        q: query.trim() || undefined,
        limit: 100,
      });
      setOrders(page.items);
      setTotal(page.total);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sid, show, type, query]);
  const refresh = usePolling(load, 10000);
  // Filters changed: load now (polling picks up the new filters too).
  useEffect(() => {
    setOrders(null);
    refresh();
  }, [load, refresh]);

  const open = (id: string) => (twoPane ? setSelected(id) : router.push(`/restaurant-order/${id}`));

  const row = ({ item: o }: { item: RestaurantOrder }) => {
    const unsent = o.lines.filter((l) => !l.voided && !l.kotId).length;
    const ready = o.kots.filter((k) => k.status === "ready").length;
    return (
      <Pressable onPress={() => open(o.id)} style={({ pressed }) => [s.listItem, pressed && { backgroundColor: colors.chip }, o.id === selected && { backgroundColor: colors.chip }]}>
        <Row style={{ justifyContent: "space-between" }}>
          <Text style={[s.body, { fontWeight: "700", flex: 1 }]} numberOfLines={1}>
            {orderTitle(o)}
          </Text>
          <Text style={[s.body, { fontWeight: "700" }]}>{formatMoney(o.total, currency)}</Text>
        </Row>
        <Row style={{ flexWrap: "wrap", marginTop: 2 }}>
          {o.online ? (
            <View style={[st.platform, { backgroundColor: platformColor(o.online.platform) }]}>
              <Text style={st.platformText}>{o.online.platform}</Text>
            </View>
          ) : (
            <Badge text={orderTypeLabel[o.type]} />
          )}
          <Badge
            text={o.online && o.status === "open" ? onlineStatusLabel[o.online.status] : orderStatusLabel[o.status]}
            tone={o.status === "billed" ? "warning" : o.status === "paid" ? "success" : o.status === "cancelled" ? "danger" : "neutral"}
          />
          {unsent && o.status === "open" ? <Badge text={`${unsent} to send`} tone="warning" /> : null}
          {ready && o.status === "open" ? <Badge text={`${ready} ready`} tone="success" /> : null}
          <Muted>
            #{o.number} · {show === "running" ? ageLabel(minutesSince(o.createdAt, now)) : new Date(o.closedAt ?? o.createdAt).toLocaleTimeString(undefined, { timeStyle: "short" })}
            {o.waiterName ? ` · ${o.waiterName}` : ""}
          </Muted>
        </Row>
      </Pressable>
    );
  };

  const list = (
    <FlatList
      data={orders ?? []}
      keyExtractor={(o) => o.id}
      renderItem={row}
      keyboardShouldPersistTaps="handled"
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
        <View style={{ padding: space.md, gap: space.sm }}>
          <Chips options={["running", "paid", "cancelled"] as const} value={show} onChange={setShow} labels={{ running: "Running", paid: "Paid today", cancelled: "Cancelled today" }} />
          <Chips options={TYPES} value={type} onChange={setType} labels={{ all: "All", dine_in: "Dine-in", takeaway: "Takeaway", delivery: "Delivery", online: "Online" }} />
          <TextInput
            value={q}
            onChangeText={setQ}
            onSubmitEditing={() => setQuery(q)}
            placeholder="Order no., customer or platform ID"
            placeholderTextColor={colors.muted}
            returnKeyType="search"
            style={s.input}
          />
          {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
          {orders && total > orders.length ? <Muted>Showing {orders.length} of {total}.</Muted> : null}
        </View>
      }
      ListEmptyComponent={orders ? <Empty text={show === "running" ? "No running orders." : "None today."} /> : undefined}
    />
  );

  if (!twoPane) return <View style={s.screen}>{list}</View>;
  return (
    <View style={[s.screen, { flexDirection: "row" }]}>
      <View style={{ width: Math.min(440, width * 0.4), borderRightWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>{list}</View>
      <View style={{ flex: 1 }}>
        {selected ? (
          <OrderView key={selected} orderId={selected} onClosed={() => (setSelected(null), refresh())} onOpenOrder={setSelected} />
        ) : (
          <Center>
            <Muted>Choose an order.</Muted>
          </Center>
        )}
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  platform: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6 },
  platformText: { color: "#fff", fontWeight: "800", fontSize: 12, textTransform: "capitalize" },
});
