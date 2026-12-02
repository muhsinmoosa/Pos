import { useCallback, useEffect, useState } from "react";
import { FlatList, Modal, Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import type { Transfer } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatDateTime, formatQty, parseQty } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Badge, Button, Card, Chips, Field, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

/** Stock sent to this store by other stores: receive it with what actually arrived. */
export function TransfersScreen() {
  const { store } = useStore();
  const [items, setItems] = useState<Transfer[]>([]);
  const [show, setShow] = useState<"in_transit" | "all">("in_transit");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receiving, setReceiving] = useState<Transfer | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await api.retail.transfers(store.id, "in"));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [store.id]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const shown = items.filter((t) => show === "all" || t.status === "in_transit");

  return (
    <View style={s.screen}>
      <FlatList
        data={shown}
        keyExtractor={(t) => t.id}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
        ListHeaderComponent={
          <View style={{ padding: space.md, gap: space.sm }}>
            <Chips options={["in_transit", "all"] as const} value={show} onChange={setShow} labels={{ in_transit: "On the way", all: "All" }} />
            {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
          </View>
        }
        ListEmptyComponent={!loading ? <Muted>{"   "}No transfers on the way to this store.</Muted> : undefined}
        renderItem={({ item: t }) => (
          <Pressable style={s.listItem} disabled={t.status !== "in_transit"} onPress={() => setReceiving(t)}>
            <Row style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={[s.body, { fontWeight: "600" }]}>
                  {t.transferNo} from {t.fromStore}
                </Text>
                <Muted>
                  {formatDateTime(t.sentAt)} · {t.lines.length} item(s){t.note ? ` · ${t.note}` : ""}
                </Muted>
              </View>
              <Badge
                text={t.status === "in_transit" ? "Receive" : t.status}
                tone={t.status === "in_transit" ? "warning" : t.status === "received" ? "success" : "neutral"}
              />
            </Row>
          </Pressable>
        )}
      />
      <ReceiveSheet
        transfer={receiving}
        onClose={() => setReceiving(null)}
        onDone={() => {
          setReceiving(null);
          load();
        }}
      />
    </View>
  );
}

function ReceiveSheet({ transfer, onClose, onDone }: { transfer: Transfer | null; onClose: () => void; onDone: () => void }) {
  const { store } = useStore();
  const [qty, setQty] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (transfer) setQty(Object.fromEntries(transfer.lines.map((l) => [l.productId, String(l.sent)])));
  }, [transfer]);

  if (!transfer) return null;
  const parsed = transfer.lines.map((l) => ({ l, q: parseQty(qty[l.productId] ?? "") }));
  const invalid = parsed.some((x) => !Number.isFinite(x.q) || x.q < 0);
  const short = parsed.filter((x) => Number.isFinite(x.q) && x.q !== x.l.sent);

  const receive = async () => {
    setBusy(true);
    try {
      await api.retail.receiveTransfer(store.id, transfer.id, parsed.map((x) => ({ productId: x.l.productId, quantity: x.q })));
      onDone();
    } catch (e) {
      showError(e, "Could not receive");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>Receive {transfer.transferNo}</H2>
          <Button title="Cancel" variant="ghost" onPress={onClose} />
        </View>
        <ScrollView contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
          <Muted>From {transfer.fromStore}. Enter what actually arrived.</Muted>
          {parsed.map(({ l, q }) => (
            <Card key={l.productId} style={{ gap: space.xs }}>
              <Text style={s.body}>{l.name}</Text>
              <Field
                label={`Arrived (sent ${formatQty(l.sent, l.unit)})`}
                value={qty[l.productId] ?? ""}
                onChangeText={(t) => setQty({ ...qty, [l.productId]: t })}
                keyboardType="decimal-pad"
              />
              {Number.isFinite(q) && q !== l.sent ? (
                <Text style={{ color: colors.warning }}>
                  {q < l.sent ? "Short" : "Over"} by {formatQty(Math.abs(l.sent - q), l.unit)}
                </Text>
              ) : null}
            </Card>
          ))}
          <Button title={short.length ? `Receive (${short.length} different)` : "Receive all"} big loading={busy} disabled={invalid} onPress={receive} />
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}
