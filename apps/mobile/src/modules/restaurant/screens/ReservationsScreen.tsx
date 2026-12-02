// Bookings: today's reservations and the waitlist (seated, cancelled and no-shows left out). Add a reservation (name,
// phone, party, time today, optional table) or a waitlist entry (name, party, quoted wait). Seat → pick a free table
// → the order opens. Cancel / No-show. Refreshes every 30 s.
import { useCallback, useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, Modal, Platform, RefreshControl, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router } from "expo-router";
import { ApiError, type FloorTable, type Reservation, type ReservationInput, type ReservationStatus } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { errorMessage, showError } from "../../../errors";
import { Badge, Button, Chips, Empty, Field, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";
import { TablePicker } from "../components";
import { usePolling } from "../util";

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString(undefined, { timeStyle: "short" }) : "");

/** The next half hour, "HH:MM". */
function nextSlot(): string {
  const d = new Date(Date.now() + 30 * 60000);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** "19:30" → that time today as RFC 3339; null for bad input. */
function todayAt(hhmm: string): string | null {
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  const d = new Date();
  d.setHours(h, min, 0, 0);
  return d.toISOString();
}

/** What updateReservation needs to keep a reservation as it is. */
const inputOf = (r: Reservation): ReservationInput => ({
  kind: r.kind,
  name: r.name,
  phone: r.phone,
  partySize: r.partySize,
  ...(r.reservedFor ? { reservedFor: r.reservedFor } : {}),
  ...(r.quotedWait != null ? { quotedWait: r.quotedWait } : {}),
  ...(r.tableId ? { tableId: r.tableId } : {}),
  notes: r.notes,
});

export function ReservationsScreen() {
  const { store } = useStore();
  const sid = store.id;
  const [list, setList] = useState<Reservation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [adding, setAdding] = useState<Reservation["kind"] | null>(null);
  const [seating, setSeating] = useState<{ r: Reservation; floor: FloorTable[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await api.restaurant.reservations(sid, { active: true }));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sid]);
  usePolling(load, 30000);

  const startSeat = async (r: Reservation) => {
    try {
      setSeating({ r, floor: await api.restaurant.floor(sid) });
    } catch (e) {
      showError(e);
    }
  };

  const seat = async (r: Reservation, tableId: string) => {
    setSeating(null);
    setBusy(r.id);
    try {
      const done = await api.restaurant.seatReservation(sid, r.id, tableId);
      load();
      if (done.orderId) router.push(`/restaurant-order/${done.orderId}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) Alert.alert("Table busy", e.body.message || "That table has a running order now.");
      else showError(e, "Could not seat");
      load();
    } finally {
      setBusy(null);
    }
  };

  const setStatus = (r: Reservation, status: ReservationStatus, label: string) =>
    Alert.alert(`${label}: ${r.name}?`, undefined, [
      { text: "Back", style: "cancel" },
      {
        text: label,
        style: "destructive",
        onPress: async () => {
          setBusy(r.id);
          try {
            await api.restaurant.updateReservation(sid, r.id, { ...inputOf(r), status });
            setList((cur) => (cur ?? []).filter((x) => x.id !== r.id));
          } catch (e) {
            showError(e, "Could not update");
            load();
          } finally {
            setBusy(null);
          }
        },
      },
    ]);

  const bookings = (list ?? []).filter((r) => r.kind === "reservation").sort((a, b) => (a.reservedFor ?? "").localeCompare(b.reservedFor ?? ""));
  const waiting = (list ?? []).filter((r) => r.kind === "waitlist").sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const card = (r: Reservation) => (
    <View key={r.id} style={[s.card, { gap: space.xs, padding: space.md }]}>
      <Row style={{ justifyContent: "space-between" }}>
        <Text style={[s.body, { fontWeight: "700", flex: 1 }]} numberOfLines={1}>
          {r.name} · {r.partySize}
        </Text>
        {r.kind === "reservation" ? (
          <Text style={[s.body, { fontWeight: "700" }]}>{time(r.reservedFor)}</Text>
        ) : (
          <Badge text={`${r.waiting} min`} tone={r.quotedWait != null && r.waiting > r.quotedWait ? "danger" : "neutral"} />
        )}
      </Row>
      <Muted>
        {[
          r.phone,
          r.tableName ? `Table ${r.tableName}` : "",
          r.kind === "waitlist" && r.quotedWait != null ? `quoted ${r.quotedWait} min` : "",
          r.notes,
        ]
          .filter(Boolean)
          .join(" · ")}
      </Muted>
      <Row>
        <Button title="Seat" loading={busy === r.id} onPress={() => startSeat(r)} style={{ flex: 1 }} />
        <Button title="Cancel" variant="secondary" disabled={busy === r.id} onPress={() => setStatus(r, "cancelled", "Cancel")} />
        <Button title="No-show" variant="ghost" disabled={busy === r.id} onPress={() => setStatus(r, "no_show", "No-show")} />
      </Row>
    </View>
  );

  return (
    <View style={s.screen}>
      <ScrollView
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
        <Row>
          <Button title="+ Reservation" variant="secondary" onPress={() => setAdding("reservation")} style={{ flex: 1 }} />
          <Button title="+ Waitlist" variant="secondary" onPress={() => setAdding("waitlist")} style={{ flex: 1 }} />
        </Row>
        {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
        <H2>Waitlist</H2>
        {list && waiting.length === 0 ? <Muted>Nobody waiting.</Muted> : null}
        {waiting.map(card)}
        <H2>Today's reservations</H2>
        {list && bookings.length === 0 ? <Empty text="No reservations left today." /> : null}
        {bookings.map(card)}
      </ScrollView>
      <AddSheet
        sid={sid}
        kind={adding}
        onClose={() => setAdding(null)}
        onSaved={(r) => {
          setAdding(null);
          setList((cur) => [...(cur ?? []), r]);
        }}
      />
      <TablePicker
        visible={!!seating}
        title={seating ? `Seat ${seating.r.name} (${seating.r.partySize})` : ""}
        tables={seating?.floor ?? []}
        onClose={() => setSeating(null)}
        onPick={(tableId) => seating && seat(seating.r, tableId)}
      />
    </View>
  );
}

function AddSheet({
  sid,
  kind,
  onClose,
  onSaved,
}: {
  sid: string;
  kind: Reservation["kind"] | null;
  onClose: () => void;
  onSaved: (r: Reservation) => void;
}) {
  const [f, setF] = useState({ name: "", phone: "", party: "2", at: "", wait: "15", tableId: "", notes: "" });
  const [tables, setTables] = useState<FloorTable["table"][]>([]);
  const [busy, setBusy] = useState(false);

  // Reset when the sheet opens.
  useEffect(() => {
    if (!kind) return;
    setF({ name: "", phone: "", party: "2", at: nextSlot(), wait: "15", tableId: "", notes: "" });
    if (kind === "reservation") api.restaurant.floor(sid).then((fl) => setTables(fl.map((t) => t.table).filter((t) => t.active)), () => setTables([]));
  }, [kind, sid]);

  const party = Number(f.party);
  const at = kind === "reservation" ? todayAt(f.at) : null;
  const wait = Number(f.wait);
  const valid =
    !!f.name.trim() &&
    Number.isInteger(party) &&
    party > 0 &&
    (kind === "reservation" ? !!at : f.wait.trim() === "" || (Number.isInteger(wait) && wait >= 0));

  const save = async () => {
    if (!kind) return;
    setBusy(true);
    try {
      const input: ReservationInput = {
        kind,
        name: f.name.trim(),
        partySize: party,
        ...(f.phone.trim() ? { phone: f.phone.trim() } : {}),
        ...(f.notes.trim() ? { notes: f.notes.trim() } : {}),
        ...(kind === "reservation" && at ? { reservedFor: at } : {}),
        ...(kind === "reservation" && f.tableId ? { tableId: f.tableId } : {}),
        ...(kind === "waitlist" && f.wait.trim() ? { quotedWait: wait } : {}),
      };
      onSaved(await api.restaurant.createReservation(sid, input));
    } catch (e) {
      showError(e, "Could not save");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={!!kind} animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>{kind === "waitlist" ? "Add to waitlist" : "New reservation"}</H2>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </View>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
          <ScrollView contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
            <Field label="Name" value={f.name} onChangeText={(name) => setF({ ...f, name })} autoFocus />
            <Field label="Phone (optional)" value={f.phone} onChangeText={(phone) => setF({ ...f, phone })} keyboardType="phone-pad" />
            <Field label="Party size" value={f.party} onChangeText={(p) => setF({ ...f, party: p.replace(/\D/g, "") })} keyboardType="number-pad" />
            {kind === "reservation" ? (
              <>
                <Field
                  label="Time today (HH:MM)"
                  value={f.at}
                  onChangeText={(v) => setF({ ...f, at: v })}
                  keyboardType="numbers-and-punctuation"
                  hint={f.at && !at ? "Enter a time like 19:30." : undefined}
                />
                {tables.length ? (
                  <>
                    <Text style={s.label}>Table (optional)</Text>
                    <Chips
                      options={["", ...tables.map((t) => t.id)]}
                      value={f.tableId}
                      onChange={(tableId) => setF({ ...f, tableId })}
                      labels={Object.fromEntries([["", "Any"], ...tables.map((t) => [t.id, `${t.name} (${t.seats})`])])}
                    />
                  </>
                ) : null}
              </>
            ) : (
              <Field
                label="Quoted wait (minutes)"
                value={f.wait}
                onChangeText={(v) => setF({ ...f, wait: v.replace(/\D/g, "") })}
                keyboardType="number-pad"
              />
            )}
            <Field label="Notes (optional)" value={f.notes} onChangeText={(notes) => setF({ ...f, notes })} placeholder="Birthday, high chair…" />
            <Button big title={kind === "waitlist" ? "Add to waitlist" : "Book"} disabled={!valid} loading={busy} onPress={save} />
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
