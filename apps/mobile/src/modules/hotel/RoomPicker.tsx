import { useEffect, useState } from "react";
import { FlatList, Modal, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { BoardRoom, Reservation } from "@pos/api-client";
import { api } from "../../api";
import { errorMessage } from "../../errors";
import { Badge, Button, Empty, H2, Loading, Muted, Row, s } from "../../ui";
import { colors, space } from "../../theme";
import { housekeepingLabel } from "./util";

/**
 * Pick a room for a reservation. Rooms of the booked type come first; another type is an upgrade at the same rate.
 * Rooms occupied tonight or out of service are shown but can't be picked (the server still has the final word: 409).
 */
export function RoomPicker({
  visible,
  storeId,
  reservation,
  onPick,
  onClose,
}: {
  visible: boolean;
  storeId: string;
  reservation: Reservation;
  onPick: (roomId: string) => void;
  onClose: () => void;
}) {
  const [rooms, setRooms] = useState<BoardRoom[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setRooms(null);
    setError(null);
    api.hotel.board(storeId).then(setRooms, (e) => setError(errorMessage(e)));
  }, [visible, storeId]);

  const typeId = reservation.roomType.id;
  const sorted = (rooms ?? [])
    .filter((b) => b.room.active)
    .sort((a, b) => Number(b.room.roomTypeId === typeId) - Number(a.room.roomTypeId === typeId));

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet">
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>{reservation.status === "checked_in" ? "Move to room" : "Assign room"}</H2>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </View>
        {error ? <Text style={{ color: colors.danger, padding: space.md }}>{error}</Text> : null}
        {!rooms && !error ? <Loading /> : null}
        {rooms ? (
          <FlatList
            data={sorted}
            keyExtractor={(b) => b.room.id}
            ListEmptyComponent={<Empty text="No rooms. Add rooms under Hotel → Rooms." />}
            renderItem={({ item: b }) => {
              const r = b.room;
              const mine = b.occupant?.id === reservation.id || b.arriving?.id === reservation.id;
              const taken = !!b.occupant && b.occupant.id !== reservation.id && !b.departing;
              const blocked = r.outOfService || taken || mine;
              const otherType = r.roomTypeId !== typeId;
              return (
                <Pressable
                  style={[s.listItem, blocked && { opacity: 0.5 }]}
                  disabled={blocked}
                  onPress={() => onPick(r.id)}
                >
                  <Row style={{ justifyContent: "space-between" }}>
                    <View style={{ flex: 1 }}>
                      <Text style={s.h2}>Room {r.number}</Text>
                      <Muted>
                        {r.roomTypeName}
                        {r.floor ? ` · floor ${r.floor}` : ""} · {housekeepingLabel[r.housekeeping]}
                      </Muted>
                    </View>
                    {mine ? (
                      <Badge text="Current" tone="success" />
                    ) : r.outOfService ? (
                      <Badge text="Out of service" tone="danger" />
                    ) : taken ? (
                      <Badge text="Occupied" tone="danger" />
                    ) : b.arriving ? (
                      <Badge text="Held for arrival" tone="warning" />
                    ) : otherType ? (
                      <Badge text="Upgrade" tone="warning" />
                    ) : null}
                  </Row>
                </Pressable>
              );
            }}
          />
        ) : null}
      </SafeAreaView>
    </Modal>
  );
}
