// Small pickers shared by the retail screens: a parent product's variants, and suppliers (core).
import { useEffect, useState } from "react";
import { FlatList, Modal, Pressable, Text, View } from "react-native";
import type { CatalogItem, Supplier } from "@pos/api-client";
import { api } from "../../api";
import { errorMessage } from "../../errors";
import { formatMoney, formatQty } from "../../format";
import { useStore } from "../../session";
import { Button, Field, Muted, Row, s } from "../../ui";
import { colors, space } from "../../theme";
import { attributesText, variantsOf } from "./lookup";

/** A parent product was picked: choose which variant (from the cache, else the server). */
export function VariantPicker({
  parent,
  catalog,
  onPick,
  onClose,
}: {
  parent: CatalogItem | null;
  catalog: CatalogItem[];
  onPick: (variant: CatalogItem) => void;
  onClose: () => void;
}) {
  const { store, currency } = useStore();
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!parent) return;
    setError("");
    const cached = variantsOf(catalog, parent.id);
    setItems(cached);
    if (cached.length) return;
    let live = true;
    api.retail.catalog(store.id, { parentId: parent.id, limit: 200 }).then(
      (p) => live && setItems(p.items),
      (e) => live && setError(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [parent, catalog, store.id]);

  return (
    <Modal visible={!!parent} animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet">
      <View style={{ flex: 1, padding: space.lg, gap: space.md, backgroundColor: colors.bg }}>
        <Row style={{ justifyContent: "space-between" }}>
          <Text style={[s.h2, { flex: 1 }]}>{parent?.name}: which one?</Text>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </Row>
        {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
        <FlatList
          data={items}
          keyExtractor={(i) => i.id}
          ListEmptyComponent={<Muted>No variants{error ? "" : " yet"}.</Muted>}
          renderItem={({ item }) => (
            <Pressable onPress={() => onPick(item)} style={{ paddingVertical: space.md, borderBottomWidth: 1, borderColor: colors.border }}>
              <Row style={{ justifyContent: "space-between" }}>
                <View style={{ flex: 1 }}>
                  <Text style={s.body}>{attributesText(item.attributes) || item.name}</Text>
                  <Muted>
                    {item.barcode || item.sku} · stock {formatQty(item.stock, item.unit)}
                  </Muted>
                </View>
                <Text style={[s.body, { fontWeight: "700" }]}>{formatMoney(item.storePrice, currency)}</Text>
              </Row>
            </Pressable>
          )}
        />
      </View>
    </Modal>
  );
}

/** Pick a supplier (core, shared by every module). */
export function SupplierPicker({ visible, onPick, onClose }: { visible: boolean; onPick: (s: Supplier) => void; onClose: () => void }) {
  const { store } = useStore();
  const [q, setQ] = useState("");
  const [items, setItems] = useState<Supplier[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!visible) return;
    let live = true;
    const t = setTimeout(() => {
      api.suppliers(store.businessId, { q: q.trim() || undefined, limit: 50 }).then(
        (p) => live && setItems(p.items.filter((x) => !x.archived)),
        (e) => live && setError(errorMessage(e)),
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [visible, q, store.businessId]);

  const add = async () => {
    try {
      onPick(await api.createSupplier(store.businessId, { name: q.trim() }));
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet">
      <View style={{ flex: 1, padding: space.lg, gap: space.md, backgroundColor: colors.bg }}>
        <Row style={{ justifyContent: "space-between" }}>
          <Text style={s.h2}>Supplier</Text>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </Row>
        {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
        <Field label="Search" value={q} onChangeText={setQ} placeholder="Name or phone" autoFocus />
        {q.trim() && !items.some((x) => x.name.toLowerCase() === q.trim().toLowerCase()) ? (
          <Button title={`+ New supplier "${q.trim()}"`} variant="secondary" onPress={add} />
        ) : null}
        <FlatList
          data={items}
          keyExtractor={(x) => x.id}
          ListEmptyComponent={<Muted>No suppliers found.</Muted>}
          renderItem={({ item }) => (
            <Pressable onPress={() => onPick(item)} style={{ paddingVertical: space.md, borderBottomWidth: 1, borderColor: colors.border }}>
              <Text style={s.body}>{item.name}</Text>
              <Muted>{[item.phone, item.taxId].filter(Boolean).join(" · ")}</Muted>
            </Pressable>
          )}
        />
      </View>
    </Modal>
  );
}
