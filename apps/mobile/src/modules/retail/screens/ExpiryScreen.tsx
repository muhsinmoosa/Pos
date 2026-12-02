import { useCallback, useState } from "react";
import { Alert, FlatList, RefreshControl, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import type { Batch } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatMoney, formatQty } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Badge, Button, Chips, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

type Filter = "near_expiry" | "expired";

/** Batches close to (or past) their expiry, with write-off of expired stock. */
export function ExpiryScreen() {
  const { store, currency } = useStore();
  const [filter, setFilter] = useState<Filter>("near_expiry");
  const [items, setItems] = useState<Batch[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    async (f: Filter = filter) => {
      setLoading(true);
      setError(null);
      try {
        setItems(await api.retail.batches(store.id, { status: f }));
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setLoading(false);
      }
    },
    [store.id, filter],
  );

  useFocusEffect(
    useCallback(() => {
      load();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [store.id]),
  );

  const writeOff = (b: Batch) =>
    Alert.alert(`Write off ${b.productName}?`, `Batch ${b.batchNo || "—"}: ${formatQty(b.quantity)} (${formatMoney(b.value, currency)}) leaves stock as expired.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Write off",
        style: "destructive",
        onPress: async () => {
          setBusy(b.id);
          try {
            await api.retail.adjustStock(store.id, { productId: b.productId, change: -b.quantity, reason: "expired", batchId: b.id, note: `Batch ${b.batchNo}` });
            await load();
          } catch (e) {
            showError(e, "Could not write off");
          } finally {
            setBusy(null);
          }
        },
      },
    ]);

  const total = items.reduce((a, b) => a + b.value, 0);

  return (
    <FlatList
      style={s.screen}
      data={items}
      keyExtractor={(b) => b.id}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => load()} />}
      ListHeaderComponent={
        <View style={{ padding: space.md, gap: space.sm }}>
          <Chips
            options={["near_expiry", "expired"] as const}
            value={filter}
            labels={{ near_expiry: "Expiring soon", expired: "Expired" }}
            onChange={(f) => {
              setFilter(f);
              load(f);
            }}
          />
          {items.length ? <Muted>Stock value {formatMoney(total, currency)}</Muted> : null}
          {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
        </View>
      }
      ListEmptyComponent={!loading ? <Muted>{"   "}{filter === "expired" ? "Nothing has expired." : "Nothing expires soon."}</Muted> : undefined}
      renderItem={({ item: b }) => (
        <View style={s.listItem}>
          <Row style={{ justifyContent: "space-between" }}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={[s.body, { fontWeight: "600" }]}>{b.productName}</Text>
              <Muted>
                Batch {b.batchNo || "—"} · {formatQty(b.quantity)} · {formatMoney(b.value, currency)}
              </Muted>
              <Muted>{b.expiresOn ? `Expires ${b.expiresOn}` : "No expiry"}</Muted>
            </View>
            <View style={{ alignItems: "flex-end", gap: space.xs }}>
              {b.status === "expired" ? (
                <Badge text="Expired" tone="danger" />
              ) : (
                <Badge text={b.daysLeft != null ? `${b.daysLeft} day(s) left` : "Soon"} tone="warning" />
              )}
              {b.status === "expired" ? <Button title="Write off" variant="danger" loading={busy === b.id} onPress={() => writeOff(b)} /> : null}
            </View>
          </Row>
        </View>
      )}
    />
  );
}
