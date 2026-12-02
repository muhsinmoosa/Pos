import { useCallback, useState } from "react";
import { FlatList, Pressable, RefreshControl, Text, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import type { StockCount } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatDateTime, formatMoney } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Prompt } from "../../../Prompt";
import { Badge, Button, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

const tone = { open: "warning", applied: "success", cancelled: "neutral" } as const;

/** Stock counts of this store: open one, then count by scanning (CountScreen). */
export function CountsScreen() {
  const { store, currency } = useStore();
  const [items, setItems] = useState<StockCount[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await api.retail.counts(store.id));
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

  const open = async (name: string) => {
    setNaming(false);
    try {
      const c = await api.retail.openCount(store.id, name.trim() || undefined);
      router.push({ pathname: "/inventory/count", params: { id: c.id } });
    } catch (e) {
      showError(e, "Could not open a count");
    }
  };

  return (
    <View style={s.screen}>
      <FlatList
        data={items}
        keyExtractor={(c) => c.id}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
        ListHeaderComponent={
          <View style={{ padding: space.md, gap: space.sm }}>
            <Button title="+ Open a count" onPress={() => setNaming(true)} />
            {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
          </View>
        }
        ListEmptyComponent={!loading ? <Muted>{"   "}No stock counts yet.</Muted> : undefined}
        renderItem={({ item: c }) => (
          <Pressable style={s.listItem} onPress={() => router.push({ pathname: "/inventory/count", params: { id: c.id } })}>
            <Row style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={[s.body, { fontWeight: "600" }]}>
                  #{c.number} {c.name}
                </Text>
                <Muted>
                  {formatDateTime(c.createdAt)} · {c.linesCounted} item(s) counted
                </Muted>
              </View>
              <View style={{ alignItems: "flex-end", gap: 4 }}>
                <Badge text={c.status} tone={tone[c.status]} />
                {c.varianceValue ? (
                  <Text style={{ color: c.varianceValue < 0 ? colors.danger : colors.success }}>{formatMoney(c.varianceValue, currency)}</Text>
                ) : null}
              </View>
            </Row>
          </Pressable>
        )}
      />
      <Prompt visible={naming} title="Open a stock count" message="A name (optional), e.g. Aisle 3" keyboardType="default" onCancel={() => setNaming(false)} onSubmit={open} />
    </View>
  );
}
