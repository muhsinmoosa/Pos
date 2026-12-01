// Online (Swiggy / Zomato) orders that are still running, grouped by their platform status: new → accepted → ready →
// dispatched. Accept sends the KOT; Ready is also set by itself when the kitchen finishes every ticket. Refreshes
// every 5 s and vibrates on new orders. On servers without online ordering the tab is hidden.
import { useCallback, useMemo, useRef, useState } from "react";
import { Alert, Linking, RefreshControl, SectionList, StyleSheet, Text, Vibration, View } from "react-native";
import { ApiError, type OnlineStatus, type RestaurantOrder } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { hasRole } from "../../../roles";
import { errorMessage, showError } from "../../../errors";
import { formatMoney, formatQty } from "../../../format";
import { Prompt } from "../../../Prompt";
import { Badge, Button, Center, Empty, H2, Muted, Row, s } from "../../../ui";
import { colors, radius, space } from "../../../theme";
import { reportTabAvailable } from "../../availability";
import { ageLabel, minutesSince, onlineStatusLabel, platformColor, useNow, usePolling } from "../util";

const GROUPS: OnlineStatus[] = ["placed", "accepted", "ready", "dispatched"];
const NEXT: Partial<Record<OnlineStatus, { status: "accepted" | "ready" | "dispatched" | "completed"; label: string }>> = {
  placed: { status: "accepted", label: "Accept" },
  accepted: { status: "ready", label: "Food ready" },
  ready: { status: "dispatched", label: "Handed to rider" },
  dispatched: { status: "completed", label: "Completed" },
};

export function OnlineScreen() {
  const { store, roles, currency } = useStore();
  const sid = store.id;
  const m = (n: number) => formatMoney(n, currency);
  const isManager = hasRole(roles, "manager");
  const now = useNow(15000);

  const [orders, setOrders] = useState<RestaurantOrder[] | null>(null);
  const [off, setOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<RestaurantOrder | null>(null);
  const seen = useRef<Set<string> | null>(null);

  const load = useCallback(async () => {
    try {
      const page = await api.restaurant.orders(sid, { type: "online", status: "running", limit: 100 });
      const list = page.items.filter((o) => o.online && o.online.status !== "completed" && o.online.status !== "cancelled");
      if (seen.current && list.some((o) => o.online?.status === "placed" && !seen.current!.has(o.id))) Vibration.vibrate([0, 500, 200, 500]);
      seen.current = new Set(list.map((o) => o.id));
      setOrders(list);
      setOff(false);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setOff(true);
        reportTabAvailable(sid, "online", false);
      } else setError(errorMessage(e));
    }
  }, [sid]);
  const refresh = usePolling(load, 5000);

  const setStatus = async (o: RestaurantOrder, status: "accepted" | "ready" | "dispatched" | "completed" | "cancelled", reason?: string) => {
    setBusy(o.id);
    try {
      const updated = await api.restaurant.setOnlineStatus(sid, o.id, status, reason);
      setOrders((cur) =>
        (cur ?? [])
          .map((x) => (x.id === o.id ? updated : x))
          .filter((x) => x.online && x.online.status !== "completed" && x.online.status !== "cancelled"),
      );
    } catch (e) {
      showError(e, "Could not update the order");
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const sections = useMemo(
    () =>
      GROUPS.map((g) => ({ key: g, title: onlineStatusLabel[g], data: (orders ?? []).filter((o) => o.online?.status === g) })).filter(
        (x) => x.data.length,
      ),
    [orders],
  );

  if (off)
    return (
      <Center>
        <Muted>Online ordering (Swiggy, Zomato) isn't available on this server.</Muted>
      </Center>
    );

  const card = ({ item: o }: { item: RestaurantOrder }) => {
    const on = o.online!;
    const next = NEXT[on.status];
    // Rejecting after accepting is for managers.
    const mayReject = on.status === "placed" || (on.status === "accepted" && isManager);
    const lines = o.lines.filter((l) => !l.voided);
    return (
      <View style={st.card}>
        <Row style={{ justifyContent: "space-between" }}>
          <Row style={{ flex: 1 }}>
            <View style={[st.platform, { backgroundColor: platformColor(on.platform) }]}>
              <Text style={st.platformText}>{on.platform}</Text>
            </View>
            <Text style={[s.h2, { flexShrink: 1 }]} numberOfLines={1}>
              {on.platformOrderId}
            </Text>
          </Row>
          <Muted>{ageLabel(minutesSince(o.createdAt, now))}</Muted>
        </Row>
        <Row style={{ flexWrap: "wrap" }}>
          <Muted>#{o.number}</Muted>
          <Badge text={onlineStatusLabel[on.status]} tone={on.status === "placed" ? "warning" : on.status === "ready" ? "success" : "neutral"} />
          {o.kots.some((k) => k.status === "ready") && on.status === "accepted" ? <Badge text="Kitchen ready" tone="success" /> : null}
        </Row>
        <View style={{ gap: 2 }}>
          {lines.map((l) => (
            <Text key={l.id} style={s.body}>
              {formatQty(l.quantity)} × {l.name}
              {l.note ? <Text style={{ color: colors.warning }}> “{l.note}”</Text> : null}
              {!l.itemId ? <Text style={{ color: colors.danger }}> (not on our menu)</Text> : null}
            </Text>
          ))}
        </View>
        <Row style={{ justifyContent: "space-between" }}>
          <Muted>{on.paymentMethod ? `Payment: ${on.paymentMethod}` : ""}</Muted>
          <Text style={[s.body, { fontWeight: "700" }]}>{m(on.platformTotal ?? o.total)}</Text>
        </Row>
        {on.platformCharges || on.platformDiscount ? (
          <Muted>
            {[on.platformCharges ? `Charges ${m(on.platformCharges)}` : "", on.platformDiscount ? `Platform discount −${m(on.platformDiscount)}` : ""]
              .filter(Boolean)
              .join(" · ")}
          </Muted>
        ) : null}
        {o.customer?.name || o.customer?.phone ? (
          <Muted>
            Customer: {[o.customer.name, o.customer.phone].filter(Boolean).join(" · ")}
          </Muted>
        ) : null}
        {o.note ? <Text style={{ color: colors.warning }}>Note: {o.note}</Text> : null}
        {on.rider?.name || on.rider?.status ? (
          <Row style={{ flexWrap: "wrap" }}>
            <Muted>
              Rider: {on.rider.name || "—"}
              {on.rider.status ? ` (${on.rider.status})` : ""}
            </Muted>
            {on.rider.phone ? <Button title={`Call ${on.rider.phone}`} variant="ghost" onPress={() => Linking.openURL(`tel:${on.rider.phone}`)} /> : null}
          </Row>
        ) : null}
        <Row>
          {next ? <Button big={on.status === "placed"} title={next.label} loading={busy === o.id} onPress={() => setStatus(o, next.status)} style={{ flex: 1 }} /> : null}
          {mayReject ? <Button title="Reject" variant="danger" disabled={busy === o.id} onPress={() => setRejecting(o)} /> : null}
        </Row>
      </View>
    );
  };

  return (
    <View style={s.screen}>
      <SectionList
        sections={sections}
        keyExtractor={(o) => o.id}
        renderItem={card}
        stickySectionHeadersEnabled={false}
        renderSectionHeader={({ section }) => (
          <Row style={{ marginTop: space.sm }}>
            <H2>{section.title}</H2>
            <Badge text={String(section.data.length)} tone={section.key === "placed" ? "warning" : "neutral"} />
          </Row>
        )}
        contentContainerStyle={{ padding: space.md, gap: space.md, maxWidth: 760, width: "100%", alignSelf: "center" }}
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
        ListHeaderComponent={error ? <Text style={{ color: colors.danger }}>{error}</Text> : undefined}
        ListEmptyComponent={orders ? <Empty text="No online orders right now. New Swiggy / Zomato orders appear here by themselves." /> : undefined}
      />
      <Prompt
        visible={!!rejecting}
        title={`Reject ${rejecting?.online?.platformOrderId ?? ""}`}
        message="Reason (sent to the platform), e.g. item out of stock"
        keyboardType="default"
        onCancel={() => setRejecting(null)}
        onSubmit={(text) => {
          const o = rejecting;
          setRejecting(null);
          if (!o) return;
          if (!text.trim()) {
            Alert.alert("Reject", "A reason is required.");
            return;
          }
          setStatus(o, "cancelled", text.trim());
        }}
      />
    </View>
  );
}

const st = StyleSheet.create({
  card: { backgroundColor: colors.card, borderRadius: radius, padding: space.md, gap: space.sm, borderWidth: 1, borderColor: colors.border },
  platform: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  platformText: { color: "#fff", fontWeight: "800", fontSize: 13, textTransform: "capitalize" },
});
