import { useCallback, useState } from "react";
import { Alert, FlatList, Pressable, RefreshControl, Text, TextInput, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import type { Sale } from "@pos/api-client";
import { api } from "../../../src/api";
import { useStore } from "../../../src/session";
import { discard, flushOutbox, retryFailed, useOutbox } from "../../../src/outbox";
import { formatDateTime, formatMoney } from "../../../src/format";
import { errorMessage } from "../../../src/errors";
import { Badge, Button, Muted, Row, s } from "../../../src/ui";
import { colors, space } from "../../../src/theme";

const PAGE = 30;

const statusTone = { completed: "success", refunded: "danger", partially_refunded: "warning" } as const;

export default function SalesList() {
  const { store, currency } = useStore();
  const pending = useOutbox(store.id);
  const [q, setQ] = useState("");
  const [sales, setSales] = useState<Sale[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const m = (n: number) => formatMoney(n, currency);

  const load = useCallback(
    async (reset: boolean, query = q) => {
      setLoading(true);
      setError(null);
      try {
        const page = await api.sales(store.id, { q: query.trim() || undefined, limit: PAGE, offset: reset ? 0 : sales.length });
        setSales(reset ? page.items : [...sales, ...page.items]);
        setTotal(page.total);
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setLoading(false);
      }
    },
    [store.id, q, sales],
  );

  useFocusEffect(
    useCallback(() => {
      load(true);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [store.id]),
  );

  const header = (
    <View>
      <TextInput
        value={q}
        onChangeText={setQ}
        onSubmitEditing={() => load(true)}
        placeholder="Search receipt no., customer…"
        placeholderTextColor={colors.muted}
        returnKeyType="search"
        style={s.search}
      />
      {pending.length ? (
        <View style={[s.card, { marginHorizontal: space.md, marginBottom: space.md, gap: space.sm, borderColor: colors.warning }]}>
          <Row style={{ justifyContent: "space-between" }}>
            <Text style={s.h2}>Pending sync ({pending.length})</Text>
            <Button
              title="Sync now"
              variant="secondary"
              onPress={() => {
                if (pending.some((p) => p.error)) retryFailed();
                else flushOutbox().then(() => load(true));
              }}
            />
          </Row>
          {pending.map((p) => (
            <View key={p.sale.id} style={{ gap: 2 }}>
              <Row style={{ justifyContent: "space-between" }}>
                <Text style={s.body}>
                  {formatDateTime(p.sale.occurredAt ?? p.queuedAt)} · {p.receiptPreview.items} item(s)
                </Text>
                <Text style={[s.body, { fontWeight: "700" }]}>{m(p.receiptPreview.total)}</Text>
              </Row>
              {p.error ? (
                <Row style={{ justifyContent: "space-between" }}>
                  <Text style={{ color: colors.danger, flex: 1 }}>Rejected: {p.error}</Text>
                  <Button
                    title="Discard"
                    variant="ghost"
                    onPress={() =>
                      Alert.alert("Discard this sale?", "It will not be recorded on the server.", [
                        { text: "Keep", style: "cancel" },
                        { text: "Discard", style: "destructive", onPress: () => discard(p.sale.id) },
                      ])
                    }
                  />
                </Row>
              ) : (
                <Muted>Waiting for connection{p.attempts ? ` · ${p.attempts} attempt(s)` : ""}</Muted>
              )}
            </View>
          ))}
        </View>
      ) : null}
      {error ? <Text style={{ color: colors.danger, marginHorizontal: space.md }}>{error}</Text> : null}
    </View>
  );

  return (
    <FlatList
      style={s.screen}
      data={sales}
      keyExtractor={(x) => x.id}
      ListHeaderComponent={header}
      refreshControl={<RefreshControl refreshing={loading && sales.length === 0} onRefresh={() => load(true)} />}
      onEndReached={() => {
        if (!loading && sales.length < total) load(false);
      }}
      onEndReachedThreshold={0.3}
      ListEmptyComponent={!loading ? <Muted>{"   "}No sales yet.</Muted> : undefined}
      renderItem={({ item }) => (
        <Pressable style={s.listItem} onPress={() => router.push({ pathname: "/sales/[id]", params: { id: item.id } })}>
          <Row style={{ justifyContent: "space-between" }}>
            <View style={{ flex: 1 }}>
              <Text style={[s.body, { fontWeight: "600" }]}>{item.receiptNo}</Text>
              <Muted>
                {formatDateTime(item.occurredAt)} · {item.cashierName}
                {item.customerName ? ` · ${item.customerName}` : ""}
              </Muted>
            </View>
            <View style={{ alignItems: "flex-end", gap: 4 }}>
              <Text style={[s.body, { fontWeight: "700" }]}>{m(item.total)}</Text>
              {item.status !== "completed" ? <Badge text={item.status.replace("_", " ")} tone={statusTone[item.status]} /> : null}
            </View>
          </Row>
        </Pressable>
      )}
    />
  );
}
