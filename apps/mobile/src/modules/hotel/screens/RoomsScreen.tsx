import { useCallback, useState } from "react";
import { FlatList, Pressable, RefreshControl, Text, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import type { Room } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { errorMessage } from "../../../errors";
import { UsageBadge } from "../../../UpgradeNotice";
import { Badge, Button, Empty, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";
import { housekeepingLabel } from "../util";

/** Rooms of this property (managers add and edit). */
export function RoomsScreen() {
  const { store, business, refreshMe } = useStore();
  const [rooms, setRooms] = useState<Room[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setRooms(await api.hotel.rooms(store.id, true));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRefreshing(false);
      setLoaded(true);
    }
    refreshMe().catch(() => {}); // usage counts
  }, [store.id, refreshMe]);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  return (
    <View style={s.screen}>
      <Row style={{ justifyContent: "space-between", padding: space.md }}>
        <UsageBadge business={business} limit="hotel.rooms" />
        <Button title="+ Add room" onPress={() => router.push("/hotel/room")} />
      </Row>
      {error ? <Text style={{ color: colors.danger, paddingHorizontal: space.md }}>{error}</Text> : null}
      <FlatList
        data={rooms}
        keyExtractor={(r) => r.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={load} />}
        ListEmptyComponent={loaded ? <Empty text="No rooms yet. Add the first one." /> : undefined}
        renderItem={({ item: r }) => (
          <Pressable
            style={[s.listItem, !r.active && { opacity: 0.55 }]}
            onPress={() => router.push({ pathname: "/hotel/room", params: { id: r.id } })}
          >
            <Row style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={s.h2}>Room {r.number}</Text>
                <Muted>
                  {r.roomTypeName}
                  {r.floor ? ` · floor ${r.floor}` : ""} · {housekeepingLabel[r.housekeeping]}
                </Muted>
              </View>
              {!r.active ? <Badge text="Removed" /> : r.outOfService ? <Badge text="Out of service" tone="warning" /> : null}
            </Row>
          </Pressable>
        )}
      />
    </View>
  );
}
