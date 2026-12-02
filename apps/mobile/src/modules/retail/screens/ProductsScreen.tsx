import { useCallback, useState } from "react";
import { FlatList, Pressable, RefreshControl, Switch, Text, TextInput, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import type { Product } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { productToInput } from "../products";
import { formatMoney } from "../../../format";
import { errorMessage, isPlanLimit, planLimitMessage, showError } from "../../../errors";
import { UpgradeNotice, UsageBadge } from "../../../UpgradeNotice";
import { Badge, Button, Chips, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

const PAGE = 50;
type Filter = "all" | "active" | "inactive";

export function ProductsScreen() {
  const { store, business, currency, refreshMe } = useStore();
  const bid = store.businessId;
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [items, setItems] = useState<Product[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limitMsg, setLimitMsg] = useState<string | null>(null);

  const load = useCallback(
    async (reset: boolean, opts?: { q?: string; filter?: Filter }) => {
      const query = opts?.q ?? q;
      const f = opts?.filter ?? filter;
      setLoading(true);
      setError(null);
      try {
        const page = await api.retail.products(bid, {
          q: query.trim() || undefined,
          active: f === "all" ? undefined : f === "active",
          limit: PAGE,
          offset: reset ? 0 : items.length,
        });
        setItems(reset ? page.items : [...items, ...page.items]);
        setTotal(page.total);
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setLoading(false);
      }
    },
    [bid, q, filter, items],
  );

  useFocusEffect(
    useCallback(() => {
      load(true);
      refreshMe().catch(() => {});
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bid]),
  );

  const toggle = async (p: Product, active: boolean) => {
    try {
      const updated = await api.retail.updateProduct(bid, p.id, { ...productToInput(p), active });
      setItems((xs) => xs.map((x) => (x.id === p.id ? updated : x)));
      refreshMe().catch(() => {});
    } catch (e) {
      if (isPlanLimit(e)) setLimitMsg(planLimitMessage(e));
      else showError(e);
    }
  };

  const header = (
    <View style={{ gap: space.sm, paddingBottom: space.sm }}>
      <Row style={{ marginHorizontal: space.md, marginTop: space.md }}>
        <TextInput
          value={q}
          onChangeText={setQ}
          onSubmitEditing={() => load(true)}
          placeholder="Search products"
          placeholderTextColor={colors.muted}
          returnKeyType="search"
          style={[s.input, { flex: 1 }]}
        />
        <Button title="+ New" onPress={() => router.push("/products/edit")} />
      </Row>
      <View style={{ marginHorizontal: space.md, gap: space.sm }}>
        <UsageBadge business={business} limit="retail.active_products" />
        <Chips
          options={["all", "active", "inactive"] as const}
          value={filter}
          onChange={(f) => {
            setFilter(f);
            load(true, { filter: f });
          }}
        />
        {limitMsg ? <UpgradeNotice message={limitMsg} onDismiss={() => setLimitMsg(null)} /> : null}
        {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
      </View>
    </View>
  );

  return (
    <FlatList
      style={s.screen}
      data={items}
      keyExtractor={(x) => x.id}
      ListHeaderComponent={header}
      refreshControl={<RefreshControl refreshing={loading && !items.length} onRefresh={() => load(true)} />}
      onEndReached={() => {
        if (!loading && items.length < total) load(false);
      }}
      ListEmptyComponent={!loading ? <Muted>{"   "}No products.</Muted> : undefined}
      renderItem={({ item }) => (
        <Pressable style={s.listItem} onPress={() => router.push({ pathname: "/products/edit", params: { id: item.id } })}>
          <Row style={{ justifyContent: "space-between" }}>
            <View style={{ flex: 1 }}>
              <Text style={[s.body, { fontWeight: "600" }, !item.active && { color: colors.muted }]}>{item.name}</Text>
              {item.hasVariants || item.variantOptions?.length || item.aboveMrp ? (
                <Row>
                  {item.hasVariants || item.variantOptions?.length ? <Badge text={`Variants: ${item.variantOptions.join(", ")}`} /> : null}
                  {item.aboveMrp ? <Badge text="Above MRP" tone="warning" /> : null}
                </Row>
              ) : null}
              <Muted>
                {formatMoney(item.price, currency)}
                {item.unit !== "each" ? `/${item.unit}` : ""}
                {item.barcode ? ` · ${item.barcode}` : ""}
                {item.sku ? ` · ${item.sku}` : ""}
              </Muted>
            </View>
            <Switch value={item.active} onValueChange={(v) => toggle(item, v)} trackColor={{ true: colors.primary }} />
          </Row>
        </Pressable>
      )}
    />
  );
}
