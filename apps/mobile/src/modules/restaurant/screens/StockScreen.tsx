// Stock (managers): ingredient stock at this outlet (low filter, adjust: purchase / count / waste / correction,
// reorder level, recent movements), dish availability switches (the menu itself is edited on the desktop app),
// wastage (an ingredient or a dish, with a reason; today's list) and the day-end count (stock becomes what was
// counted; the variance is shown), and deliveries from a central kitchen (receive). Purchasing is desktop-only.
import { useCallback, useEffect, useMemo, useState } from "react";
import { FlatList, KeyboardAvoidingView, Modal, Platform, RefreshControl, ScrollView, Switch, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { IngredientMovement, MenuItem, RestaurantStockCount, StockLine, StockReason, WastageReport, WasteReason } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { errorMessage, showError } from "../../../errors";
import { formatDateTime, formatMoney, formatQty, parseQty } from "../../../format";
import { Badge, Button, Chips, Empty, Field, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";
import { FoodDot } from "../components";
import { loadMenu, outletPrice } from "../menu";
import { usePolling } from "../util";
import { KitchenDeliveries } from "./KitchenDeliveries";

const REASONS: StockReason[] = ["purchase", "count", "waste", "correction"];
const reasonHelp: Record<StockReason, string> = {
  purchase: "Delivered from a supplier — quantity is added.",
  count: "Physical count — stock is set to what you counted.",
  waste: "Spoilt, spilt or thrown away — quantity is removed.",
  correction: "Fix a mistake — enter a positive or negative change.",
};
const movementLabel: Record<IngredientMovement["reason"], string> = {
  purchase: "Purchase",
  count: "Count",
  waste: "Waste",
  correction: "Correction",
  kot: "Used (KOT)",
  kot_cancelled: "Returned (cancelled KOT)",
  production: "Made (prep)",
  production_use: "Used in prep",
  transfer_out: "Sent to an outlet",
  transfer_in: "From the central kitchen",
};

type Section = "ingredients" | "dishes" | "wastage" | "count" | "deliveries";
const SECTIONS: Section[] = ["ingredients", "dishes", "wastage", "count", "deliveries"];

export function StockScreen() {
  const { store } = useStore();
  const sid = store.id;
  const [tab, setTab] = useState<Section>("ingredients");
  return (
    <View style={s.screen}>
      <View style={{ padding: space.md, paddingBottom: 0 }}>
        <Chips
          options={SECTIONS}
          value={tab}
          onChange={setTab}
          labels={{ ingredients: "Ingredients", dishes: "Dishes", wastage: "Wastage", count: "Day-end count", deliveries: "Kitchen deliveries" }}
        />
      </View>
      {tab === "ingredients" ? (
        <Ingredients sid={sid} />
      ) : tab === "dishes" ? (
        <Dishes sid={sid} businessId={store.businessId} />
      ) : tab === "wastage" ? (
        <Wastage sid={sid} businessId={store.businessId} />
      ) : tab === "count" ? (
        <Count sid={sid} />
      ) : (
        <KitchenDeliveries sid={sid} />
      )}
    </View>
  );
}

function Ingredients({ sid }: { sid: string }) {
  const { currency } = useStore();
  const [low, setLow] = useState(false);
  const [q, setQ] = useState("");
  const [lines, setLines] = useState<StockLine[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [adjusting, setAdjusting] = useState<StockLine | null>(null);

  const load = useCallback(async () => {
    try {
      setLines(await api.restaurant.stock(sid, low || undefined));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sid, low]);
  const refresh = usePolling(load, 60000);
  useEffect(() => {
    refresh();
  }, [load, refresh]);

  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return (lines ?? []).filter((l) => !n || l.ingredient.name.toLowerCase().includes(n));
  }, [lines, q]);

  return (
    <>
      <FlatList
        data={shown}
        keyExtractor={(l) => l.ingredient.id}
        keyboardShouldPersistTaps="handled"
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
            <TextInput value={q} onChangeText={setQ} placeholder="Search ingredients" placeholderTextColor={colors.muted} style={s.input} />
            <Chips options={["all", "low"] as const} value={low ? "low" : "all"} onChange={(v) => setLow(v === "low")} labels={{ all: "All", low: "Low stock" }} />
            {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
          </View>
        }
        ListEmptyComponent={lines ? <Empty text={low ? "Nothing is low." : "No ingredients yet. Owners add them with recipes on the desktop app."} /> : undefined}
        renderItem={({ item: l }) => (
          <View style={s.listItem}>
            <Row style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={s.body}>{l.ingredient.name}</Text>
                <Muted>
                  Reorder at {formatQty(l.reorderLevel, l.ingredient.unit)} · {formatMoney(l.ingredient.cost, currency)}/{l.ingredient.unit}
                </Muted>
              </View>
              <View style={{ alignItems: "flex-end", gap: 2 }}>
                <Text style={[s.body, { fontWeight: "700" }, l.low && { color: colors.danger }]}>{formatQty(l.quantity, l.ingredient.unit)}</Text>
                {l.low ? <Badge text="Low" tone="danger" /> : null}
              </View>
              <Button title="Adjust" variant="secondary" onPress={() => setAdjusting(l)} />
            </Row>
          </View>
        )}
      />
      <AdjustSheet
        sid={sid}
        line={adjusting}
        onClose={() => setAdjusting(null)}
        onSaved={(updated) => {
          setLines((cur) => (cur ?? []).map((x) => (x.ingredient.id === updated.ingredient.id ? updated : x)));
          setAdjusting(null);
        }}
      />
    </>
  );
}

function AdjustSheet({ sid, line, onClose, onSaved }: { sid: string; line: StockLine | null; onClose: () => void; onSaved: (l: StockLine) => void }) {
  const [reason, setReason] = useState<StockReason>("purchase");
  const [qty, setQty] = useState("");
  const [note, setNote] = useState("");
  const [reorder, setReorder] = useState("");
  const [busy, setBusy] = useState(false);
  const [moves, setMoves] = useState<IngredientMovement[] | null>(null);

  useEffect(() => {
    if (!line) return;
    setReason("purchase");
    setQty("");
    setNote("");
    setReorder(String(line.reorderLevel));
    setMoves(null);
    api.restaurant.movements(sid, line.ingredient.id).then(setMoves, () => setMoves([]));
  }, [line, sid]);

  if (!line) return null;
  const unit = line.ingredient.unit;
  const n = parseQty(qty);
  const r = parseQty(reorder);
  const reorderChanged = reorder.trim() !== "" && Number.isFinite(r) && r >= 0 && r !== line.reorderLevel;
  const qtyValid = qty.trim() !== "" && Number.isFinite(n) && (reason === "correction" ? n !== 0 : reason === "count" ? n >= 0 : n > 0);
  const preview = !qtyValid
    ? null
    : reason === "count"
      ? n
      : reason === "waste"
        ? line.quantity - n
        : line.quantity + n;

  const save = async () => {
    setBusy(true);
    try {
      const body: Parameters<typeof api.restaurant.adjustStock>[1] = { ingredientId: line.ingredient.id };
      if (qtyValid) {
        body.reason = reason;
        if (reason === "count") body.setTo = n;
        else body.change = reason === "waste" ? -Math.abs(n) : reason === "purchase" ? Math.abs(n) : n;
        if (note.trim()) body.note = note.trim();
      }
      if (reorderChanged) body.reorderLevel = r;
      onSaved(await api.restaurant.adjustStock(sid, body));
    } catch (e) {
      showError(e, "Could not save");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>{line.ingredient.name}</H2>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </View>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
          <ScrollView contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
            <Text style={s.body}>
              On hand: <Text style={{ fontWeight: "700" }}>{formatQty(line.quantity, unit)}</Text>
            </Text>
            <Chips options={REASONS} value={reason} onChange={setReason} />
            <Muted>{reasonHelp[reason]}</Muted>
            <Field
              label={reason === "count" ? `Counted (${unit})` : reason === "correction" ? `Change (${unit}, + or −)` : `Quantity (${unit})`}
              value={qty}
              onChangeText={setQty}
              keyboardType={reason === "correction" ? "numbers-and-punctuation" : "decimal-pad"}
              hint={preview != null ? `New stock: ${formatQty(preview, unit)}` : undefined}
            />
            <Field label="Note (optional)" value={note} onChangeText={setNote} placeholder={reason === "purchase" ? "Supplier, bill no." : ""} />
            <Field label={`Reorder level (${unit})`} value={reorder} onChangeText={setReorder} keyboardType="decimal-pad" hint="Shown as low at or below this." />
            <Button title="Save" big loading={busy} disabled={!qtyValid && !reorderChanged} onPress={save} />
            <H2>Recent movements</H2>
            {moves == null ? <Muted>Loading…</Muted> : moves.length === 0 ? <Muted>None yet.</Muted> : null}
            {(moves ?? []).slice(0, 30).map((mv) => (
              <Row key={mv.id} style={{ justifyContent: "space-between" }}>
                <View style={{ flex: 1 }}>
                  <Text style={s.body}>{movementLabel[mv.reason] ?? mv.reason}</Text>
                  <Muted>
                    {formatDateTime(mv.createdAt)}
                    {mv.note ? ` · ${mv.note}` : ""}
                  </Muted>
                </View>
                <Text style={[s.body, { color: mv.change < 0 ? colors.danger : colors.success }]}>
                  {mv.change > 0 ? "+" : ""}
                  {formatQty(mv.change, unit)}
                </Text>
              </Row>
            ))}
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}

/** Dish availability at this outlet: switch a dish off ("86") or back on. */
function Dishes({ sid, businessId }: { sid: string; businessId: string }) {
  const { currency } = useStore();
  const [items, setItems] = useState<MenuItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [onlyOff, setOnlyOff] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await loadMenu(sid, businessId)).items);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sid, businessId]);
  usePolling(load, 60000);

  const toggle = async (item: MenuItem, enabled: boolean) => {
    setSaving(item.id);
    try {
      // Send the current outlet price back, or it would reset to the menu price.
      const updated = await api.restaurant.setOutletItem(sid, item.id, { enabled, priceOverride: item.outlet?.priceOverride ?? null });
      setItems((cur) => (cur ?? []).map((x) => (x.id === item.id ? updated : x)));
    } catch (e) {
      showError(e, "Could not change");
    } finally {
      setSaving(null);
    }
  };

  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return (items ?? []).filter(
      (i) => (!n || i.name.toLowerCase().includes(n) || i.shortCode.toLowerCase().startsWith(n)) && (!onlyOff || !(i.outlet?.available ?? true)),
    );
  }, [items, q, onlyOff]);

  return (
    <FlatList
      data={shown}
      keyExtractor={(i) => i.id}
      keyboardShouldPersistTaps="handled"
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
          <TextInput value={q} onChangeText={setQ} placeholder="Search dishes" placeholderTextColor={colors.muted} style={s.input} />
          <Chips options={["all", "off"] as const} value={onlyOff ? "off" : "all"} onChange={(v) => setOnlyOff(v === "off")} labels={{ all: "All dishes", off: "Sold out / off" }} />
          <Muted>Switched-off dishes can't be ordered here or online. Menu and recipes are edited on the desktop app.</Muted>
          {items?.[0]?.outlet?.switchLocked ? <Muted>Head office switches dishes on and off for every outlet (chain controls).</Muted> : null}
          {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
        </View>
      }
      ListEmptyComponent={items ? <Empty text="No dishes." /> : undefined}
      renderItem={({ item }) => {
        const o = item.outlet;
        const left = o?.portionsLeft;
        return (
          <View style={s.listItem}>
            <Row>
              <FoodDot type={item.foodType} />
              <View style={{ flex: 1 }}>
                <Text style={s.body}>{item.name}</Text>
                <Row style={{ flexWrap: "wrap" }}>
                  <Muted>
                    {formatMoney(outletPrice(item), currency)} · {item.station}
                    {item.recipe.length ? ` · ${item.recipe.length} ingredients` : ""}
                  </Muted>
                  {o && o.enabled && !o.available ? <Badge text="Out of ingredients" tone="danger" /> : null}
                  {left != null && o?.available ? <Badge text={`${left} left`} tone={left <= 5 ? "warning" : "neutral"} /> : null}
                </Row>
              </View>
              <Switch
                value={o?.enabled ?? true}
                disabled={saving === item.id || !!o?.switchLocked}
                onValueChange={(v) => toggle(item, v)}
                trackColor={{ true: colors.primary }}
              />
            </Row>
          </View>
        );
      }}
    />
  );
}

const WASTE_REASONS: WasteReason[] = ["spoiled", "expired", "overcooked", "dropped", "returned", "staff_meal", "other"];
const wasteLabel: Record<WasteReason, string> = {
  spoiled: "Spoiled",
  expired: "Expired",
  overcooked: "Overcooked",
  dropped: "Dropped",
  returned: "Returned",
  staff_meal: "Staff meal",
  other: "Other",
};

/** Write off an ingredient or a dish (its recipe), with a reason; today's wastage below. */
function Wastage({ sid, businessId }: { sid: string; businessId: string }) {
  const { currency } = useStore();
  const [kind, setKind] = useState<"ingredient" | "dish">("ingredient");
  const [stock, setStock] = useState<StockLine[]>([]);
  const [dishes, setDishes] = useState<MenuItem[]>([]);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<{ id: string; name: string; unit: string } | null>(null);
  const [qty, setQty] = useState("");
  const [reason, setReason] = useState<WasteReason>("spoiled");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<WastageReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [st, menu, rep] = await Promise.all([api.restaurant.stock(sid), loadMenu(sid, businessId), api.restaurant.wastageReport(sid)]);
      setStock(st);
      setDishes(menu.items);
      setReport(rep);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sid, businessId]);
  usePolling(load, 60000);

  const matches = useMemo(() => {
    const n = q.trim().toLowerCase();
    if (!n) return [];
    const all =
      kind === "ingredient"
        ? stock.map((l) => ({ id: l.ingredient.id, name: l.ingredient.name, unit: l.ingredient.unit as string }))
        : dishes.map((d) => ({ id: d.id, name: d.name, unit: "portions" }));
    return all.filter((x) => x.name.toLowerCase().includes(n)).slice(0, 8);
  }, [q, kind, stock, dishes]);

  const n = parseQty(qty);
  const valid = !!picked && Number.isFinite(n) && n > 0;

  const save = async () => {
    if (!picked) return;
    setBusy(true);
    try {
      await api.restaurant.waste(sid, {
        ...(kind === "ingredient" ? { ingredientId: picked.id } : { itemId: picked.id }),
        quantity: n,
        reason,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setPicked(null);
      setQ("");
      setQty("");
      setNote("");
      load();
    } catch (e) {
      showError(e, "Could not save");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <Chips
        options={["ingredient", "dish"] as const}
        value={kind}
        onChange={(k) => {
          setKind(k);
          setPicked(null);
          setQ("");
        }}
        labels={{ ingredient: "Ingredient", dish: "Dish" }}
      />
      {picked ? (
        <Row style={{ justifyContent: "space-between" }}>
          <Text style={[s.body, { fontWeight: "700", flex: 1 }]}>{picked.name}</Text>
          <Button title="Change" variant="ghost" onPress={() => setPicked(null)} />
        </Row>
      ) : (
        <>
          <TextInput
            value={q}
            onChangeText={setQ}
            placeholder={kind === "ingredient" ? "Search ingredients" : "Search dishes"}
            placeholderTextColor={colors.muted}
            style={s.input}
          />
          {matches.map((x) => (
            <Button key={x.id} title={x.name} variant="secondary" onPress={() => setPicked(x)} />
          ))}
        </>
      )}
      <Field label={`Quantity (${picked?.unit ?? (kind === "dish" ? "portions" : "unit")})`} value={qty} onChangeText={setQty} keyboardType="decimal-pad" />
      <Text style={s.label}>Reason</Text>
      <Chips options={WASTE_REASONS} value={reason} onChange={setReason} labels={wasteLabel} />
      <Field label="Note (optional)" value={note} onChangeText={setNote} />
      <Button big title="Write off" disabled={!valid} loading={busy} onPress={save} />
      {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
      {report ? (
        <View style={{ gap: space.xs }}>
          <Row style={{ justifyContent: "space-between" }}>
            <H2>Today</H2>
            <Text style={[s.body, { fontWeight: "700" }]}>{formatMoney(report.cost, currency)}</Text>
          </Row>
          {report.entries.length === 0 ? <Muted>Nothing wasted today.</Muted> : null}
          {report.entries.map((w) => (
            <Row key={w.id} style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={s.body}>
                  {formatQty(w.quantity)} × {w.name}
                </Text>
                <Muted>
                  {wasteLabel[w.reason] ?? w.reason}
                  {w.note ? ` · ${w.note}` : ""} · {formatDateTime(w.createdAt)}
                </Muted>
              </View>
              <Text style={s.body}>{formatMoney(w.cost, currency)}</Text>
            </Row>
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

/** Day-end count: type what is on the shelf; stock becomes that and the variance is shown. Blank = not counted. */
function Count({ sid }: { sid: string }) {
  const { currency } = useStore();
  const [lines, setLines] = useState<StockLine[] | null>(null);
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RestaurantStockCount | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setLines(await api.restaurant.stock(sid));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [sid]);
  useEffect(() => {
    load();
  }, [load]);

  const entered = Object.entries(counted)
    .filter(([, t]) => t.trim() !== "")
    .map(([ingredientId, t]) => ({ ingredientId, counted: parseQty(t) }));
  const bad = entered.some((x) => !Number.isFinite(x.counted) || x.counted < 0);
  const shown = (lines ?? []).filter((l) => !q.trim() || l.ingredient.name.toLowerCase().includes(q.trim().toLowerCase()));

  const submit = async () => {
    setBusy(true);
    try {
      setResult(await api.restaurant.countStock(sid, { lines: entered }));
      setCounted({});
      load();
    } catch (e) {
      showError(e, "Could not save the count");
    } finally {
      setBusy(false);
    }
  };

  if (result)
    return (
      <ScrollView contentContainerStyle={s.content}>
        <Row style={{ justifyContent: "space-between" }}>
          <H2>Count saved</H2>
          <Text style={[s.body, { fontWeight: "700" }, result.varianceCost < 0 && { color: colors.danger }]}>
            {formatMoney(result.varianceCost, currency)}
          </Text>
        </Row>
        <Muted>Variance = counted − expected. Stock is now what was counted.</Muted>
        {result.lines.map((l) => (
          <Row key={l.ingredientId} style={{ justifyContent: "space-between" }}>
            <View style={{ flex: 1 }}>
              <Text style={s.body}>{l.name}</Text>
              <Muted>
                Expected {formatQty(l.expected, l.unit)} · counted {formatQty(l.counted, l.unit)}
              </Muted>
            </View>
            <View style={{ alignItems: "flex-end" }}>
              <Text style={[s.body, { color: l.variance < 0 ? colors.danger : l.variance > 0 ? colors.success : colors.text }]}>
                {l.variance > 0 ? "+" : ""}
                {formatQty(l.variance, l.unit)}
              </Text>
              <Muted>{formatMoney(l.varianceCost, currency)}</Muted>
            </View>
          </Row>
        ))}
        <Button title="New count" variant="secondary" onPress={() => setResult(null)} />
      </ScrollView>
    );

  return (
    <FlatList
      data={shown}
      keyExtractor={(l) => l.ingredient.id}
      keyboardShouldPersistTaps="handled"
      ListHeaderComponent={
        <View style={{ padding: space.md, gap: space.sm }}>
          <Muted>Enter what you counted. Leave blank what you didn't count.</Muted>
          <TextInput value={q} onChangeText={setQ} placeholder="Search ingredients" placeholderTextColor={colors.muted} style={s.input} />
          {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
          <Button
            big
            title={entered.length ? `Save count (${entered.length})` : "Save count"}
            disabled={!entered.length || bad}
            loading={busy}
            onPress={submit}
          />
          {bad ? <Text style={{ color: colors.danger }}>Fix the quantities marked in red.</Text> : null}
        </View>
      }
      ListEmptyComponent={lines ? <Empty text="No ingredients yet." /> : undefined}
      renderItem={({ item: l }) => {
        const t = counted[l.ingredient.id] ?? "";
        const v = parseQty(t);
        const invalid = t.trim() !== "" && (!Number.isFinite(v) || v < 0);
        return (
          <View style={s.listItem}>
            <Row>
              <View style={{ flex: 1 }}>
                <Text style={s.body}>{l.ingredient.name}</Text>
                <Muted>
                  Expected {formatQty(l.quantity, l.ingredient.unit)}
                  {t.trim() && !invalid ? ` · variance ${formatQty(v - l.quantity, l.ingredient.unit)}` : ""}
                </Muted>
              </View>
              <TextInput
                value={t}
                onChangeText={(x) => setCounted((cur) => ({ ...cur, [l.ingredient.id]: x }))}
                keyboardType="decimal-pad"
                placeholder={l.ingredient.unit}
                placeholderTextColor={colors.muted}
                style={[s.input, { width: 110, textAlign: "right" }, invalid && { borderColor: colors.danger }]}
              />
            </Row>
          </View>
        );
      }}
    />
  );
}
