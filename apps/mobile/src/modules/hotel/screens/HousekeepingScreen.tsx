import { useCallback, useState } from "react";
import { FlatList, Pressable, RefreshControl, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import type { BoardRoom, Housekeeping } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { errorMessage, showError } from "../../../errors";
import { Badge, Chips, Empty, Muted, Row, s } from "../../../ui";
import { colors, radius, space } from "../../../theme";
import { housekeepingColor, housekeepingLabel } from "../util";

type Filter = "all" | "dirty" | "clean" | "inspected";
const STATUSES: readonly Housekeeping[] = ["dirty", "clean", "inspected"];

/** Room status board for housekeepers: big buttons to mark each room dirty, clean or inspected. */
export function HousekeepingScreen() {
  const { store } = useStore();
  const [rooms, setRooms] = useState<BoardRoom[]>([]);
  const [filter, setFilter] = useState<Filter>("all");
  const [refreshing, setRefreshing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setRooms(await api.hotel.board(store.id));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRefreshing(false);
      setLoaded(true);
    }
  }, [store.id]);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const set = async (b: BoardRoom, status: Housekeeping) => {
    if (b.room.housekeeping === status) return;
    const prev = rooms;
    setSaving(b.room.id);
    setRooms((rs) => rs.map((x) => (x.room.id === b.room.id ? { ...x, room: { ...x.room, housekeeping: status } } : x)));
    try {
      const room = await api.hotel.setHousekeeping(store.id, b.room.id, status);
      setRooms((rs) => rs.map((x) => (x.room.id === room.id ? { ...x, room } : x)));
    } catch (e) {
      setRooms(prev);
      showError(e, `Could not update room ${b.room.number}`);
    } finally {
      setSaving(null);
    }
  };

  const shown = filter === "all" ? rooms : rooms.filter((b) => b.room.housekeeping === filter);
  const count = (h: Housekeeping) => rooms.filter((b) => b.room.housekeeping === h).length;

  return (
    <View style={s.screen}>
      <View style={{ padding: space.md, paddingBottom: 0 }}>
        <Chips<Filter>
          options={["all", "dirty", "clean", "inspected"]}
          value={filter}
          onChange={setFilter}
          labels={{
            all: `All ${rooms.length}`,
            dirty: `Dirty ${count("dirty")}`,
            clean: `Clean ${count("clean")}`,
            inspected: `Inspected ${count("inspected")}`,
          }}
        />
      </View>
      {error ? <Text style={{ color: colors.danger, padding: space.md }}>{error}</Text> : null}
      <FlatList
        data={shown}
        keyExtractor={(b) => b.room.id}
        contentContainerStyle={{ padding: space.md, gap: space.md }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={load} />}
        ListEmptyComponent={loaded ? <Empty text={filter === "dirty" ? "No dirty rooms. Nice work!" : "No rooms."} /> : undefined}
        renderItem={({ item: b }) => <RoomCard b={b} busy={saving === b.room.id} onSet={(h) => set(b, h)} />}
      />
    </View>
  );
}

function RoomCard({ b, busy, onSet }: { b: BoardRoom; busy: boolean; onSet: (h: Housekeeping) => void }) {
  const { room, occupant, arriving, departing } = b;
  const hk = housekeepingColor[room.housekeeping];
  const where = occupant
    ? departing
      ? `Departing today · ${occupant.guest.name}`
      : `Occupied · ${occupant.guest.name}`
    : arriving
      ? `Arriving today · ${arriving.guest.name}`
      : "Vacant";
  return (
    <View style={[s.card, { gap: space.md, borderLeftWidth: 6, borderLeftColor: hk.fg }]}>
      <Row style={{ justifyContent: "space-between" }}>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 28, fontWeight: "800", color: colors.text }}>{room.number}</Text>
          <Muted>
            {room.roomTypeName}
            {room.floor ? ` · floor ${room.floor}` : ""}
          </Muted>
        </View>
        <View style={{ alignItems: "flex-end", gap: space.xs }}>
          <Badge text={housekeepingLabel[room.housekeeping]} tone={room.housekeeping === "dirty" ? "danger" : room.housekeeping === "clean" ? "success" : "neutral"} />
          {room.outOfService ? <Badge text="Out of service" tone="warning" /> : null}
        </View>
      </Row>
      <Text style={[s.body, { color: occupant || arriving ? colors.text : colors.muted }]}>{where}</Text>
      {room.notes ? <Muted>{room.notes}</Muted> : null}
      <Row style={{ gap: space.sm }}>
        {STATUSES.map((h) => {
          const active = room.housekeeping === h;
          const c = housekeepingColor[h];
          return (
            <Pressable
              key={h}
              accessibilityRole="button"
              accessibilityState={{ selected: active, disabled: busy }}
              disabled={busy}
              onPress={() => onSet(h)}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 56,
                borderRadius: radius,
                alignItems: "center",
                justifyContent: "center",
                borderWidth: 2,
                borderColor: c.fg,
                backgroundColor: active ? c.fg : c.bg,
                opacity: pressed || busy ? 0.7 : 1,
              })}
            >
              <Text style={{ fontSize: 16, fontWeight: "700", color: active ? "#FFFFFF" : c.fg }}>{housekeepingLabel[h]}</Text>
            </Pressable>
          );
        })}
      </Row>
    </View>
  );
}
