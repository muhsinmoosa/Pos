import { useCallback, useEffect, useState } from "react";
import { FlatList, KeyboardAvoidingView, Modal, Platform, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import type { AdjustmentReason, InventoryItem, StockMovement } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatDateTime, formatQty, parseQty } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Badge, Button, Chips, Field, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

const PAGE = 50;
const REASONS: AdjustmentReason[] = ["receive", "count", "damage", "expired", "return", "correction"];

/** Inventory's other pages (stack routes under app/(main)/inventory/). */
const PAGES = [
  { title: "Expiry", path: "/inventory/expiry" },
  { title: "Stock counts", path: "/inventory/counts" },
  { title: "Transfers in", path: "/inventory/transfers" },
  { title: "Receive goods", path: "/inventory/receive" },
  { title: "Reorder", path: "/inventory/reorder" },
] as const;
const reasonHelp: Record<AdjustmentReason, string> = {
  receive: "Stock delivered — quantity is added.",
  count: "Physical count — stock is set to the quantity you counted.",
  damage: "Damaged — quantity is removed.",
  expired: "Expired — quantity is written off (batches: use Expiry to pick the batch).",
  return: "Customer/supplier return into stock — quantity is added.",
  correction: "Fix a mistake — enter a positive or negative change.",
};

export function InventoryScreen() {
  const { store } = useStore();
  const [q, setQ] = useState("");
  const [lowStock, setLowStock] = useState(false);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState<InventoryItem | null>(null);

  const load = useCallback(
    async (reset: boolean, opts?: { lowStock?: boolean }) => {
      const low = opts?.lowStock ?? lowStock;
      setLoading(true);
      setError(null);
      try {
        const page = await api.retail.inventory(store.id, { q: q.trim() || undefined, lowStock: low || undefined, limit: PAGE, offset: reset ? 0 : items.length });
        setItems(reset ? page.items : [...items, ...page.items]);
        setTotal(page.total);
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setLoading(false);
      }
    },
    [store.id, q, lowStock, items],
  );

  useFocusEffect(
    useCallback(() => {
      load(true);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [store.id]),
  );

  return (
    <View style={s.screen}>
      <FlatList
        data={items}
        keyExtractor={(x) => x.product.id}
        ListHeaderComponent={
          <View style={{ padding: space.md, gap: space.sm }}>
            <View style={s.chips}>
              {PAGES.map((p) => (
                <Button key={p.path} title={p.title} variant="secondary" onPress={() => router.push(p.path)} />
              ))}
            </View>
            <TextInput
              value={q}
              onChangeText={setQ}
              onSubmitEditing={() => load(true)}
              placeholder="Search stock"
              placeholderTextColor={colors.muted}
              returnKeyType="search"
              style={s.input}
            />
            <Chips
              options={["all", "low"] as const}
              value={lowStock ? "low" : "all"}
              labels={{ all: "All items", low: "Low stock" }}
              onChange={(v) => {
                setLowStock(v === "low");
                load(true, { lowStock: v === "low" });
              }}
            />
            {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
          </View>
        }
        refreshControl={<RefreshControl refreshing={loading && !items.length} onRefresh={() => load(true)} />}
        onEndReached={() => {
          if (!loading && items.length < total) load(false);
        }}
        ListEmptyComponent={!loading ? <Muted>{"   "}{lowStock ? "Nothing is low on stock." : "No stock items."}</Muted> : undefined}
        renderItem={({ item }) => {
          const low = item.quantity <= item.reorderLevel;
          return (
            <Pressable style={s.listItem} onPress={() => setAdjusting(item)}>
              <Row style={{ justifyContent: "space-between" }}>
                <View style={{ flex: 1 }}>
                  <Text style={[s.body, { fontWeight: "600" }]}>{item.product.name}</Text>
                  <Muted>
                    {item.product.barcode || item.product.sku} · reorder at {formatQty(item.reorderLevel, item.product.unit)}
                    {item.nextExpiry ? ` · expires ${item.nextExpiry}` : ""}
                  </Muted>
                </View>
                <View style={{ alignItems: "flex-end", gap: 4 }}>
                  <Text style={[s.h2, low && { color: colors.danger }]}>{formatQty(item.quantity, item.product.unit)}</Text>
                  {low ? <Badge text="Low" tone="danger" /> : null}
                </View>
              </Row>
            </Pressable>
          );
        }}
      />
      <AdjustSheet
        item={adjusting}
        onClose={() => setAdjusting(null)}
        onSaved={(updated) => {
          setItems((xs) => xs.map((x) => (x.product.id === updated.product.id ? updated : x)));
          setAdjusting(null);
        }}
      />
    </View>
  );
}

function AdjustSheet({
  item,
  onClose,
  onSaved,
}: {
  item: InventoryItem | null;
  onClose: () => void;
  onSaved: (i: InventoryItem) => void;
}) {
  const { store } = useStore();
  const [reason, setReason] = useState<AdjustmentReason>("receive");
  const [qty, setQty] = useState("");
  const [note, setNote] = useState("");
  const [batchNo, setBatchNo] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [reorder, setReorder] = useState("");
  const [busy, setBusy] = useState(false);
  const [movements, setMovements] = useState<StockMovement[]>([]);

  useEffect(() => {
    if (!item) return;
    setReason("receive");
    setQty("");
    setNote("");
    setBatchNo("");
    setExpiresOn("");
    setReorder(String(item.reorderLevel));
    setMovements([]);
    api.retail.movements(store.id, item.product.id).then((m) => setMovements(m.slice(0, 20)), () => {});
  }, [item, store.id]);

  if (!item) return null;
  const unit = item.product.unit;
  const n = parseQty(qty);
  // Stock coming in to a batch-tracked product goes to a batch (number and expiry).
  const batchIn = item.product.trackBatches && (reason === "receive" || reason === "return");
  const badExpiry = batchIn && !!expiresOn.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(expiresOn.trim());
  const valid = Number.isFinite(n) && (reason === "correction" ? n !== 0 : reason === "count" ? n >= 0 : n > 0) && !badExpiry;

  const save = async () => {
    setBusy(true);
    try {
      let change: number | undefined;
      let setTo: number | undefined;
      if (reason === "count") setTo = n;
      else if (reason === "damage" || reason === "expired") change = -Math.abs(n);
      else if (reason === "correction") change = n;
      else change = Math.abs(n);
      let updated = await api.retail.adjustStock(store.id, { productId: item.product.id, change, setTo, reason, note: note.trim() || undefined, ...(batchIn ? { batchNo: batchNo.trim() || undefined, expiresOn: expiresOn.trim() || null } : {}) });
      const r = parseQty(reorder);
      if (Number.isFinite(r) && r !== item.reorderLevel) {
        updated = await api.retail.updateStockSettings(store.id, item.product.id, { priceOverride: item.priceOverride, reorderLevel: r });
      }
      onSaved(updated);
    } catch (e) {
      showError(e, "Could not adjust stock");
    } finally {
      setBusy(false);
    }
  };

  const saveReorderOnly = async () => {
    const r = parseQty(reorder);
    if (!Number.isFinite(r)) return;
    setBusy(true);
    try {
      onSaved(await api.retail.updateStockSettings(store.id, item.product.id, { priceOverride: item.priceOverride, reorderLevel: r }));
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>{item.product.name}</H2>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </View>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
          <ScrollView contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
            <Text style={s.body}>In stock: {formatQty(item.quantity, unit)}</Text>
            <Chips options={REASONS} value={reason} onChange={setReason} />
            <Muted>{reasonHelp[reason]}</Muted>
            <Field
              label={reason === "count" ? `Counted quantity (${unit})` : reason === "correction" ? `Change (+/−, ${unit})` : `Quantity (${unit})`}
              value={qty}
              onChangeText={setQty}
              keyboardType={reason === "correction" ? "numbers-and-punctuation" : "decimal-pad"}
            />
            {batchIn ? (
              <Row style={{ alignItems: "flex-start" }}>
                <View style={{ flex: 1 }}>
                  <Field label="Batch no." value={batchNo} onChangeText={setBatchNo} autoCapitalize="characters" />
                </View>
                <View style={{ flex: 1 }}>
                  <Field label="Expires on" value={expiresOn} onChangeText={setExpiresOn} placeholder="YYYY-MM-DD" />
                </View>
              </Row>
            ) : null}
            {badExpiry ? <Text style={{ color: colors.danger }}>Expiry as YYYY-MM-DD.</Text> : null}
            <Field label="Note" value={note} onChangeText={setNote} placeholder="Invoice no., supplier…" />
            <Field label={`Reorder level (${unit})`} value={reorder} onChangeText={setReorder} keyboardType="decimal-pad" />
            <Button title="Save adjustment" big onPress={save} loading={busy} disabled={!valid} />
            {!qty.trim() ? <Button title="Save reorder level only" variant="secondary" onPress={saveReorderOnly} disabled={busy} /> : null}
            {movements.length ? (
              <View style={{ gap: space.xs, marginTop: space.md }}>
                <H2>Recent movements</H2>
                {movements.map((mv) => (
                  <Row key={mv.id} style={{ justifyContent: "space-between" }}>
                    <Muted>
                      {formatDateTime(mv.createdAt)} · {mv.reason}
                      {mv.note ? ` · ${mv.note}` : ""}
                    </Muted>
                    <Text style={[s.body, { color: mv.change < 0 ? colors.danger : colors.success }]}>
                      {mv.change > 0 ? "+" : ""}
                      {formatQty(mv.change, unit)}
                    </Text>
                  </Row>
                ))}
              </View>
            ) : null}
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
