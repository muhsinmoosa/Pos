import { useCallback, useState } from "react";
import { Alert, RefreshControl, ScrollView, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import type { ReorderSuggestion, Supplier } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatMoney, formatQty } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { SupplierPicker } from "../pickers";
import { Button, Card, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

interface Group {
  supplierId: string | null;
  supplierName: string;
  items: ReorderSuggestion[];
}

function groupBySupplier(items: ReorderSuggestion[]): Group[] {
  const map = new Map<string, Group>();
  for (const x of items) {
    const k = x.supplierId ?? "";
    const g = map.get(k) ?? { supplierId: x.supplierId, supplierName: x.supplierName ?? "No supplier yet", items: [] };
    g.items.push(x);
    map.set(k, g);
  }
  // Known suppliers first, then items never bought.
  return [...map.values()].sort((a, b) => (a.supplierId ? 0 : 1) - (b.supplierId ? 0 : 1) || a.supplierName.localeCompare(b.supplierName));
}

/** What to order (stock, sales speed, what's on order), as draft purchase orders per supplier. */
export function ReorderScreen() {
  const { store, currency } = useStore();
  const [items, setItems] = useState<ReorderSuggestion[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Items with no supplier yet: choose who to order them from.
  const [pickFor, setPickFor] = useState<Group | null>(null);
  const m = (n: number) => formatMoney(n, currency);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await api.retail.reorder(store.id));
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

  const draft = async (g: Group, supplier: Pick<Supplier, "id" | "name">) => {
    setBusy(g.supplierId ?? "");
    try {
      const po = await api.retail.draftReorder(store.id, { supplierId: supplier.id, productIds: g.items.map((x) => x.productId) });
      Alert.alert("Draft order made", `${po.poNo} for ${supplier.name}: ${po.lines.length} item(s), ${m(po.total)}. Review and send it on the desktop.`);
      load();
    } catch (e) {
      showError(e, "Could not draft the order");
    } finally {
      setBusy(null);
    }
  };

  const groups = groupBySupplier(items);

  return (
    <ScrollView style={s.screen} contentContainerStyle={s.content} refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}>
      {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
      {!loading && !items.length && !error ? <Muted>Nothing needs ordering right now.</Muted> : null}
      {groups.map((g) => (
        <Card key={g.supplierId ?? "none"} style={{ gap: space.sm }}>
          <Row style={{ justifyContent: "space-between" }}>
            <H2>{g.supplierName}</H2>
            <Muted>{m(g.items.reduce((a, x) => a + Math.round(x.cost * x.suggested), 0))}</Muted>
          </Row>
          {g.items.map((x) => (
            <Row key={x.productId} style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
              <View style={{ flex: 1 }}>
                <Text style={s.body}>{x.name}</Text>
                <Muted>
                  Stock {formatQty(x.stock, x.unit)} · reorder at {formatQty(x.reorderLevel, x.unit)}
                  {x.onOrder ? ` · on order ${formatQty(x.onOrder, x.unit)}` : ""} · sells {formatQty(x.perDay)}/day
                </Muted>
              </View>
              <Text style={[s.body, { fontWeight: "700" }]}>{formatQty(x.suggested, x.unit)}</Text>
            </Row>
          ))}
          <Button
            title={g.supplierId ? "Draft order" : "Choose supplier and draft order"}
            variant="secondary"
            loading={busy === (g.supplierId ?? "")}
            onPress={() => (g.supplierId ? draft(g, { id: g.supplierId, name: g.supplierName }) : setPickFor(g))}
          />
        </Card>
      ))}
      <SupplierPicker
        visible={!!pickFor}
        onClose={() => setPickFor(null)}
        onPick={(sp) => {
          const g = pickFor;
          setPickFor(null);
          if (g) draft(g, sp);
        }}
      />
    </ScrollView>
  );
}
