import { useCallback, useState } from "react";
import { FlatList, RefreshControl, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import type { RoomType } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatMoney, formatPercentBps } from "../../../format";
import { errorMessage } from "../../../errors";
import { Badge, Empty, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

/** Room types and base rates (read-only on mobile; owners/admins edit them on the web). */
export function RoomTypesScreen() {
  const { store, currency } = useStore();
  const [types, setTypes] = useState<RoomType[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setTypes(await api.hotel.roomTypes(store.businessId));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRefreshing(false);
      setLoaded(true);
    }
  }, [store.businessId]);
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  return (
    <View style={s.screen}>
      {error ? <Text style={{ color: colors.danger, padding: space.md }}>{error}</Text> : null}
      <FlatList
        data={types}
        keyExtractor={(t) => t.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={load} />}
        ListHeaderComponent={<Muted>{"  Rates are per night. Owners and admins change them on the web back office."}</Muted>}
        ListEmptyComponent={loaded ? <Empty text="No room types yet." /> : undefined}
        renderItem={({ item: t }) => (
          <View style={[s.listItem, !t.active && { opacity: 0.55 }]}>
            <Row style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={s.h2}>
                  {t.name} <Text style={s.muted}>{t.code}</Text>
                </Text>
                <Muted>
                  Up to {t.maxAdults} adults, {t.maxChildren} children · tax {formatPercentBps(t.taxRateBps)}
                </Muted>
                {t.description ? <Muted>{t.description}</Muted> : null}
              </View>
              <View style={{ alignItems: "flex-end", gap: space.xs }}>
                <Text style={s.h2}>{formatMoney(t.baseRate, currency)}</Text>
                {!t.active ? <Badge text="Inactive" /> : null}
              </View>
            </Row>
          </View>
        )}
      />
    </View>
  );
}
