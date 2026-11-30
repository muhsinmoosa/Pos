import { useCallback, useEffect, useState } from "react";
import { FlatList, Pressable, RefreshControl, Text, TextInput, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import type { Reservation, ReservationStatus } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatMoney } from "../../../format";
import { errorMessage } from "../../../errors";
import { Badge, Button, Chips, Empty, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";
import { formatDay, propertyToday, statusLabel, statusTone } from "../util";

type Segment = "arrivals" | "inhouse" | "departures";

/** Arrivals today / In house / Departures today, with search and "New booking". */
export function FrontDeskScreen() {
  const { store, currency } = useStore();
  const [segment, setSegment] = useState<Segment>("arrivals");
  const [q, setQ] = useState("");
  const [term, setTerm] = useState(""); // q, debounced
  const [items, setItems] = useState<Reservation[]>([]);
  const [total, setTotal] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    const today = propertyToday(store.timezone);
    const search = term.trim();
    let query: { status?: ReservationStatus; arriving?: string; leaving?: string; q?: string; limit: number };
    if (search) query = { q: search, limit: 100 };
    else if (segment === "arrivals") query = { arriving: today, status: "confirmed", limit: 100 };
    else if (segment === "inhouse") query = { status: "checked_in", limit: 100 };
    else query = { leaving: today, limit: 100 };
    try {
      const page = await api.hotel.reservations(store.id, query);
      // Departures: guests still in house first, then those who already left.
      // (The leaving filter matches by date only, so drop cancelled stays and no-shows.)
      const list =
        segment === "departures" && !search
          ? page.items.filter((r) => r.status === "checked_in" || r.status === "checked_out").sort((a, b) => rank(a.status) - rank(b.status))
          : page.items;
      setItems(list);
      setTotal(page.total);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRefreshing(false);
      setLoaded(true);
    }
  }, [store.id, store.timezone, segment, term]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );
  // Search as you type (debounced).
  useEffect(() => {
    const t = setTimeout(() => setTerm(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  const searching = !!term.trim();
  return (
    <View style={s.screen}>
      <Row style={{ paddingRight: space.md }}>
        <TextInput
          style={[s.search, { flex: 1 }]}
          placeholder="Search guest, phone, confirmation no."
          placeholderTextColor={colors.muted}
          value={q}
          onChangeText={setQ}
          clearButtonMode="while-editing"
          returnKeyType="search"
        />
        <Button title="+ New" onPress={() => router.push("/frontdesk/new")} />
      </Row>
      {!searching ? (
        <View style={{ paddingHorizontal: space.md }}>
          <Chips<Segment>
            options={["arrivals", "inhouse", "departures"]}
            value={segment}
            onChange={setSegment}
            labels={{ arrivals: "Arrivals today", inhouse: "In house", departures: "Departures today" }}
          />
        </View>
      ) : null}
      {error ? <Text style={{ color: colors.danger, padding: space.md }}>{error}</Text> : null}
      <FlatList
        data={items}
        keyExtractor={(r) => r.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={load} />}
        contentContainerStyle={{ paddingTop: space.md }}
        ListEmptyComponent={loaded ? <Empty text={searching ? "No reservations found." : emptyText[segment]} /> : undefined}
        ListFooterComponent={total > items.length ? <Muted>{`  Showing ${items.length} of ${total}. Search to narrow down.`}</Muted> : undefined}
        renderItem={({ item: r }) => (
          <Pressable style={s.listItem} onPress={() => router.push({ pathname: "/frontdesk/[id]", params: { id: r.id } })}>
            <Row style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={s.h2} numberOfLines={1}>
                  {r.guest.name}
                </Text>
                <Muted>
                  {r.confirmationNo} · {r.roomType.name} · {r.room ? `Room ${r.room.number}` : "No room yet"}
                </Muted>
                <Muted>
                  {formatDay(r.arrival)} → {formatDay(r.departure)} · {r.nights} night{r.nights === 1 ? "" : "s"} · {r.adults + r.children} guest
                  {r.adults + r.children === 1 ? "" : "s"}
                </Muted>
              </View>
              <View style={{ alignItems: "flex-end", gap: space.xs }}>
                <Badge text={statusLabel[r.status]} tone={statusTone(r.status)} />
                {r.balance !== 0 ? (
                  <Text style={{ fontWeight: "700", color: r.balance > 0 ? colors.danger : colors.warning }}>
                    {r.balance > 0 ? "Owes " : "Credit "}
                    {formatMoney(Math.abs(r.balance), currency)}
                  </Text>
                ) : null}
              </View>
            </Row>
          </Pressable>
        )}
      />
    </View>
  );
}

const rank = (s: ReservationStatus) => (s === "checked_in" ? 0 : 1);

const emptyText: Record<Segment, string> = {
  arrivals: "No more arrivals today.",
  inhouse: "No guests in house.",
  departures: "No departures today.",
};
