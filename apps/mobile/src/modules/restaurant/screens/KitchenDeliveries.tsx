// Central kitchen deliveries (managers, in Stock): what a central kitchen dispatched to this outlet, received here
// with what actually arrived (stock goes up; a different quantity is noted and audited), and this outlet's indents
// with their status. Raising indents and the kitchen's own side (review, production, dispatch) are on the desktop app.
import { useCallback, useEffect, useState } from "react";
import { FlatList, KeyboardAvoidingView, Modal, Platform, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { Indent, KitchenTransfer } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { errorMessage } from "../../../errors";
import { formatDateTime, formatMoney, formatQty, parseQty } from "../../../format";
import { Badge, Button, Empty, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";
import { usePolling } from "../util";

const indentLabel: Record<Indent["status"], string> = {
  requested: "Requested",
  approved: "Approved",
  rejected: "Rejected",
  dispatched: "On its way",
  received: "Received",
  cancelled: "Cancelled",
};

/** The deliveries list: transfers on their way first, then received ones, then this outlet's indents. */
export function KitchenDeliveries({ sid }: { sid: string }) {
  const { currency } = useStore();
  const [transfers, setTransfers] = useState<KitchenTransfer[] | null>(null);
  const [indents, setIndents] = useState<Indent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<KitchenTransfer | null>(null);
  const load = useCallback(async () => {
    try {
      const [t, i] = await Promise.all([api.restaurant.kitchenTransfers(sid, { direction: "incoming" }), api.restaurant.indents(sid)]);
      setTransfers([...t.filter((x) => x.status === "dispatched"), ...t.filter((x) => x.status !== "dispatched")]);
      setIndents(i.filter((x) => x.status !== "received" && x.status !== "cancelled"));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sid]);
  const refresh = usePolling(load, 30000);
  useEffect(() => {
    refresh();
  }, [load, refresh]);
  return (
    <>
      <FlatList
        data={transfers ?? []}
        keyExtractor={(t) => t.id}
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
            {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
            {indents.length > 0 ? (
              <View style={{ gap: space.xs }}>
                <H2>Open indents</H2>
                {indents.map((i) => (
                  <Row key={i.id} style={{ justifyContent: "space-between" }}>
                    <Text style={s.body}>
                      {i.indentNo} · {i.kitchen.name}
                    </Text>
                    <Badge text={indentLabel[i.status]} tone={i.status === "rejected" ? "danger" : "warning"} />
                  </Row>
                ))}
              </View>
            ) : null}
            <H2>From the central kitchen</H2>
          </View>
        }
        ListEmptyComponent={transfers ? <Empty text="Nothing dispatched to this outlet." /> : undefined}
        renderItem={({ item: t }) => (
          <View style={s.listItem}>
            <Row style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={s.body}>
                  {t.transferNo} · {t.from.name}
                </Text>
                <Muted>
                  {formatDateTime(t.createdAt)} · {t.lines.length} item{t.lines.length === 1 ? "" : "s"} · {formatMoney(t.value, currency)}
                </Muted>
              </View>
              {t.status === "dispatched" ? (
                <Button title="Receive" onPress={() => setOpen(t)} />
              ) : (
                <Badge text={t.discrepancy ? "Received, short" : "Received"} tone={t.discrepancy ? "warning" : "success"} />
              )}
            </Row>
          </View>
        )}
      />
      <ReceiveSheet
        sid={sid}
        transfer={open}
        onClose={() => setOpen(null)}
        onDone={() => {
          setOpen(null);
          void load();
        }}
      />
    </>
  );
}

function ReceiveSheet({ sid, transfer: t, onClose, onDone }: { sid: string; transfer: KitchenTransfer | null; onClose: () => void; onDone: () => void }) {
  const [got, setGot] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (t) {
      setGot(Object.fromEntries(t.lines.map((l) => [l.ingredientId, String(l.sent)])));
      setNotes({});
      setError(null);
    }
  }, [t]);
  if (!t) return null;
  const bad = t.lines.some((l) => {
    const v = parseQty(got[l.ingredientId] ?? "");
    return !Number.isFinite(v) || v < 0;
  });
  const receive = async () => {
    setBusy(true);
    try {
      await api.restaurant.receiveTransfer(sid, t.id, {
        lines: t.lines.map((l) => ({ ingredientId: l.ingredientId, quantity: parseQty(got[l.ingredientId] ?? ""), note: notes[l.ingredientId]?.trim() || undefined })),
      });
      onDone();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={s.screen}>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
          <ScrollView contentContainerStyle={{ padding: space.md, gap: space.sm }} keyboardShouldPersistTaps="handled">
            <H2>
              Receive {t.transferNo} from {t.from.name}
            </H2>
            <Muted>Enter what arrived. A different quantity needs a note; it is recorded for the manager.</Muted>
            {t.lines.map((l) => {
              const v = parseQty(got[l.ingredientId] ?? "");
              const diff = Number.isFinite(v) && v !== l.sent;
              return (
                <View key={l.ingredientId} style={[s.listItem, { gap: space.xs }]}>
                  <Row style={{ justifyContent: "space-between" }}>
                    <Text style={[s.body, { flex: 1 }]}>{l.name}</Text>
                    <Muted>sent {formatQty(l.sent, l.unit)}</Muted>
                  </Row>
                  <TextInput
                    value={got[l.ingredientId] ?? ""}
                    onChangeText={(x) => setGot({ ...got, [l.ingredientId]: x })}
                    keyboardType="decimal-pad"
                    style={s.input}
                    accessibilityLabel={`Arrived ${l.name}`}
                  />
                  {diff ? (
                    <TextInput
                      value={notes[l.ingredientId] ?? ""}
                      onChangeText={(x) => setNotes({ ...notes, [l.ingredientId]: x })}
                      placeholder="Why different (spilt, short…)"
                      placeholderTextColor={colors.muted}
                      style={s.input}
                    />
                  ) : null}
                </View>
              );
            })}
            {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
            <Row style={{ gap: space.sm }}>
              <Button title="Back" variant="secondary" onPress={onClose} />
              <Button title="Receive into stock" onPress={receive} disabled={bad} loading={busy} />
            </Row>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
