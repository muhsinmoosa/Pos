// One restaurant order: the menu to add dishes (tap = 1, long-press = quantity + note) and the order itself with
// "To send" / "Sent" (per KOT), send to kitchen, bill, pay, void, move table, cancel. Used as a full screen on
// phones (app/restaurant-order/[id].tsx) and as the right pane of Tables / Orders on tablets.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, FlatList, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ApiError, type FloorTable, type MenuItem, type OrderLine, type PaymentMethod, type RestaurantOrder } from "@pos/api-client";
import { api } from "../../api";
import { useStore } from "../../session";
import { hasRole } from "../../roles";
import { errorMessage, showError } from "../../errors";
import { formatMoney, formatPercentBps, formatQty } from "../../format";
import { Prompt } from "../../Prompt";
import { Badge, Button, Center, H2, Loading, Muted, Row, s } from "../../ui";
import { colors, radius, space } from "../../theme";
import { FoodDot, ItemSheet, PaySheet, TablePicker } from "./components";
import { isAvailable, outletPrice, useMenu } from "./menu";
import {
  kotStatusLabel,
  kotTone,
  methodLabel,
  onlineStatusLabel,
  orderStatusLabel,
  orderTitle,
  orderTypeLabel,
  parsePercentBps,
  usePolling,
} from "./util";

/** A dish tapped in but not saved on the order yet (saved after a short pause, on Send, and on leaving). */
interface DraftLine {
  key: string;
  itemId: string;
  name: string;
  quantity: number;
  note: string;
  unitPrice: number;
}

const SAVE_AFTER_MS = 1500;
const WIDE = 760;

export function OrderView({ orderId, onClosed, onChanged }: { orderId: string; onClosed?: () => void; onChanged?: (o: RestaurantOrder) => void }) {
  const { store, roles, currency } = useStore();
  const sid = store.id;
  const m = (n: number) => formatMoney(n, currency);
  const isManager = hasRole(roles, "manager");
  const mayDiscount = hasRole(roles, "biller", "manager");

  const [order, setOrderState] = useState<RestaurantOrder | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const { menu, error: menuError, reload: reloadMenu } = useMenu(sid, store.businessId);
  const [width, setWidth] = useState(0);
  const wide = width >= WIDE;

  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const setOrder = useCallback((o: RestaurantOrder) => {
    setOrderState(o);
    onChangedRef.current?.(o);
  }, []);

  // Draft lines (not on the server yet).
  const [draft, setDraftState] = useState<DraftLine[]>([]);
  const draftRef = useRef<DraftLine[]>([]);
  const [saving, setSaving] = useState<DraftLine[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const setDraft = (d: DraftLine[]) => {
    draftRef.current = d;
    setDraftState(d);
  };
  const chain = useRef<Promise<RestaurantOrder | null>>(Promise.resolve(null));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const doFlush = useCallback(async (): Promise<RestaurantOrder | null> => {
    const batch = draftRef.current;
    if (!batch.length) return null;
    draftRef.current = [];
    setDraftState([]);
    setSaving(batch);
    try {
      const o = await api.restaurant.addLines(
        sid,
        orderId,
        batch.map((d) => ({ itemId: d.itemId, quantity: d.quantity, ...(d.note ? { note: d.note } : {}) })),
      );
      setOrder(o);
      setSaveError(null);
      return o;
    } catch (e) {
      // Keep them so nothing tapped in is lost; Send tries again.
      const merged = [...batch, ...draftRef.current];
      draftRef.current = merged;
      setDraftState(merged);
      setSaveError(errorMessage(e));
      if (e instanceof ApiError) reloadMenu(); // e.g. a dish was switched off meanwhile
      throw e;
    } finally {
      setSaving([]);
    }
  }, [sid, orderId, setOrder, reloadMenu]);

  /** Saves the draft (serialised); resolves with the order after it, or null if there was nothing to save. */
  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    chain.current = chain.current.then(doFlush, doFlush);
    return chain.current;
  }, [doFlush]);

  const scheduleFlush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      flush().catch(() => {});
    }, SAVE_AFTER_MS);
  }, [flush]);

  // Leaving the screen: save what's left.
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(
    () => () => {
      if (draftRef.current.length) flushRef.current().catch(() => {});
    },
    [],
  );

  const load = useCallback(async () => {
    try {
      const o = await api.restaurant.order(sid, orderId);
      setOrder(o);
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, [sid, orderId, setOrder]);
  // KOT statuses change in the kitchen: keep the order fresh.
  usePolling(load, 10000);
  useEffect(() => {
    setOrderState(null);
    setDraft([]);
    load();
  }, [load]);

  // UI state
  const [q, setQ] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [sheetItem, setSheetItem] = useState<MenuItem | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [moving, setMoving] = useState<FloorTable[] | null>(null);
  const [prompt, setPrompt] = useState<null | { kind: "discount" | "cancel" | "void"; line?: OrderLine }>(null);

  const add = (item: MenuItem, quantity = 1, note = "") => {
    if (!isAvailable(item)) return;
    const key = `${item.id}|${note}`;
    const cur = draftRef.current;
    const i = cur.findIndex((d) => d.key === key);
    const next =
      i >= 0
        ? cur.map((d, j) => (j === i ? { ...d, quantity: d.quantity + quantity } : d))
        : [...cur, { key, itemId: item.id, name: item.name, quantity, note, unitPrice: outletPrice(item) }];
    setDraft(next);
    scheduleFlush();
  };
  const changeDraft = (key: string, delta: number) => {
    setDraft(draftRef.current.map((d) => (d.key === key ? { ...d, quantity: d.quantity + delta } : d)).filter((d) => d.quantity > 0));
    scheduleFlush();
  };

  const run = async (label: string, f: () => Promise<RestaurantOrder | void>, errTitle: string): Promise<RestaurantOrder | undefined> => {
    setBusy(label);
    try {
      const o = (await f()) || undefined;
      if (o) setOrder(o);
      return o;
    } catch (e) {
      showError(e, errTitle);
      load();
    } finally {
      setBusy(null);
    }
  };

  const sendToKitchen = () =>
    run(
      "send",
      async () => {
        await flush();
        try {
          return await api.restaurant.sendKOT(sid, orderId);
        } catch (e) {
          if (e instanceof ApiError && e.status === 422) {
            Alert.alert("Nothing new to send", e.body.message || "Every item is already with the kitchen.");
            return;
          }
          throw e;
        }
      },
      "Could not send to the kitchen",
    );

  const doBill = (discountBps: number) =>
    run(
      "bill",
      async () => {
        await flush();
        return api.restaurant.bill(sid, orderId, discountBps);
      },
      "Could not bill",
    );

  const bill = () => {
    if (mayDiscount) setPrompt({ kind: "discount" });
    else
      Alert.alert("Print the bill?", "Items can't be added after billing unless the bill is reopened.", [
        { text: "Cancel", style: "cancel" },
        { text: "Bill", onPress: () => doBill(0) },
      ]);
  };

  const pay = async (p: { method: PaymentMethod; amount: number; reference?: string }) => {
    const o = await run("pay", () => api.restaurant.pay(sid, orderId, p), "Payment failed");
    if (o && o.status === "paid") {
      setPaying(false);
      Alert.alert("Paid", o.change ? `Give change: ${m(o.change)}` : `${orderTitle(o)} is closed.`, [{ text: "OK", onPress: () => onClosed?.() }]);
    }
  };

  const voidLine = (line: OrderLine) => {
    if (line.kotId) {
      if (!isManager) {
        Alert.alert("Ask a manager", "Only a manager can void an item the kitchen already has.");
        return;
      }
      setPrompt({ kind: "void", line });
      return;
    }
    Alert.alert(`Remove ${line.name}?`, undefined, [
      { text: "Keep", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => run("void", () => api.restaurant.voidLine(sid, orderId, line.id), "Could not remove") },
    ]);
  };

  const startMove = async () => {
    try {
      setMoving(await api.restaurant.floor(sid));
    } catch (e) {
      showError(e);
    }
  };

  const markServed = (kotId: string) =>
    run(
      "served",
      async () => {
        await api.restaurant.setKOTStatus(sid, kotId, "served");
        return api.restaurant.order(sid, orderId);
      },
      "Could not mark served",
    );

  const onPrompt = (text: string) => {
    const p = prompt;
    setPrompt(null);
    if (!p) return;
    if (p.kind === "discount") {
      const bps = text.trim() ? parsePercentBps(text) : 0;
      if (Number.isNaN(bps)) {
        Alert.alert("Discount", "Enter a percentage between 0 and 100.");
        return;
      }
      doBill(bps);
    } else if (p.kind === "cancel") {
      if (!text.trim()) return Alert.alert("Cancel order", "A reason is required.");
      run("cancel", () => api.restaurant.cancel(sid, orderId, text.trim()), "Could not cancel").then((o) => {
        if (o) onClosed?.();
      });
    } else if (p.kind === "void" && p.line) {
      if (!text.trim()) return Alert.alert("Void", "A reason is required for items the kitchen already has.");
      run("void", () => api.restaurant.voidLine(sid, orderId, p.line!.id, text.trim()), "Could not void");
    }
  };

  // Menu filtering
  const items = useMemo(() => {
    const all = menu?.items ?? [];
    const needle = q.trim().toLowerCase();
    return all.filter(
      (i) =>
        (category === "all" || (i.categoryId ?? "none") === category) &&
        (!needle || i.name.toLowerCase().includes(needle) || i.shortCode.toLowerCase().startsWith(needle)),
    );
  }, [menu, q, category]);
  const categoryOptions = useMemo(() => {
    const used = new Set((menu?.items ?? []).map((i) => i.categoryId ?? "none"));
    const cats = (menu?.categories ?? []).filter((c) => used.has(c.id));
    return [{ id: "all", name: "All" }, ...cats, ...(used.has("none") && cats.length ? [{ id: "none", name: "Other" }] : [])];
  }, [menu]);
  const draftQty = useMemo(() => {
    const out = new Map<string, number>();
    for (const d of [...draft, ...saving]) out.set(d.itemId, (out.get(d.itemId) ?? 0) + d.quantity);
    return out;
  }, [draft, saving]);

  if (!order) {
    if (loadError)
      return (
        <Center>
          <Muted>{loadError}</Muted>
          <Button title="Try again" onPress={load} />
        </Center>
      );
    return <Loading />;
  }

  const open = order.status === "open";
  const canAdd = open && order.type !== "online";
  const live = order.lines.filter((l) => !l.voided);
  const unsent = live.filter((l) => !l.kotId);
  const toSendCount = unsent.length + draft.length + saving.length;
  const draftTotal = [...draft, ...saving].reduce((a, d) => a + d.unitPrice * d.quantity, 0);

  const header = (
    <View style={st.header}>
      <View style={{ flex: 1 }}>
        <Text style={s.h2} numberOfLines={1}>
          {orderTitle(order)}
        </Text>
        <Muted>
          #{order.number} · {orderTypeLabel[order.type]}
          {order.covers ? ` · ${order.covers} guests` : ""}
          {order.waiterName ? ` · ${order.waiterName}` : ""}
        </Muted>
      </View>
      <Badge
        text={order.online ? onlineStatusLabel[order.online.status] : orderStatusLabel[order.status]}
        tone={order.status === "billed" ? "warning" : order.status === "paid" ? "success" : order.status === "cancelled" ? "danger" : "neutral"}
      />
    </View>
  );

  const menuPane = (
    <View style={{ flex: 1 }}>
      <TextInput
        value={q}
        onChangeText={setQ}
        placeholder="Search dish or code"
        placeholderTextColor={colors.muted}
        autoCorrect={false}
        style={[s.search, { marginBottom: space.xs }]}
      />
      {categoryOptions.length > 2 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: space.sm, paddingHorizontal: space.md, paddingBottom: space.sm }}>
          {categoryOptions.map((c) => (
            <Pressable key={c.id} onPress={() => setCategory(c.id)} style={[s.chip, c.id === category && { backgroundColor: colors.primary, borderColor: colors.primary }]}>
              <Text style={[s.chipText, { textTransform: "none" }, c.id === category && { color: colors.primaryText }]}>{c.name}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
      {menuError && !menu ? <Text style={{ color: colors.danger, paddingHorizontal: space.md }}>{errorMessage(menuError)}</Text> : null}
      <FlatList
        data={items}
        keyExtractor={(i) => i.id}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={menu ? <Muted>{q ? "No dish matches." : "The menu is empty."}</Muted> : <Loading />}
        contentContainerStyle={{ paddingBottom: space.xl }}
        renderItem={({ item }) => {
          const avail = isAvailable(item);
          const left = item.outlet?.portionsLeft;
          const inCart = draftQty.get(item.id);
          return (
            <Pressable
              disabled={!avail}
              onPress={() => add(item)}
              onLongPress={() => setSheetItem(item)}
              delayLongPress={350}
              style={({ pressed }) => [s.listItem, st.dish, pressed && { backgroundColor: colors.chip }, !avail && { opacity: 0.45 }]}
            >
              <FoodDot type={item.foodType} />
              <View style={{ flex: 1 }}>
                <Text style={s.body} numberOfLines={2}>
                  {item.name}
                </Text>
                <Row>
                  {item.shortCode ? <Muted>{item.shortCode}</Muted> : null}
                  {!avail ? <Badge text="Sold out" tone="danger" /> : left != null && left <= 5 ? <Badge text={`${left} left`} tone="warning" /> : null}
                </Row>
              </View>
              {inCart ? <Badge text={`+${formatQty(inCart)}`} tone="success" /> : null}
              <Text style={[s.body, { fontWeight: "600" }]}>{m(outletPrice(item))}</Text>
            </Pressable>
          );
        }}
      />
    </View>
  );

  const lineRow = (l: OrderLine) => (
    <Pressable key={l.id} disabled={l.voided || !open} onLongPress={() => voidLine(l)} onPress={() => !l.kotId && voidLine(l)} style={st.line}>
      <View style={{ flex: 1 }}>
        <Text style={[s.body, l.voided && st.voided]}>
          {formatQty(l.quantity)} × {l.name}
        </Text>
        {l.note ? <Text style={st.note}>“{l.note}”</Text> : null}
        {l.voided ? <Muted>Void{l.voidReason ? `: ${l.voidReason}` : ""}</Muted> : null}
      </View>
      <Text style={[s.body, l.voided && st.voided]}>{m(l.amount)}</Text>
      {open && !l.voided && (!l.kotId || isManager) ? <Text style={st.x}>✕</Text> : null}
    </Pressable>
  );

  const cartBody = (
    <>
      {saveError ? <Text style={{ color: colors.danger }}>Not saved yet: {saveError}</Text> : null}
      {canAdd || unsent.length ? (
        <View style={{ gap: space.xs }}>
          <Row style={{ justifyContent: "space-between" }}>
            <H2>To send</H2>
            {toSendCount ? <Badge text={String(toSendCount)} tone="warning" /> : null}
          </Row>
          {toSendCount === 0 ? <Muted>Tap dishes to add them. Long-press for quantity and a note.</Muted> : null}
          {unsent.map(lineRow)}
          {[...saving, ...draft].map((d) => {
            const isSaving = saving.includes(d);
            return (
              <View key={d.key + (isSaving ? "-s" : "")} style={st.line}>
                <View style={{ flex: 1 }}>
                  <Text style={s.body}>
                    {formatQty(d.quantity)} × {d.name}
                  </Text>
                  {d.note ? <Text style={st.note}>“{d.note}”</Text> : null}
                  {isSaving ? <Muted>Saving…</Muted> : null}
                </View>
                <Text style={s.body}>{m(d.unitPrice * d.quantity)}</Text>
                {!isSaving ? (
                  <Row style={{ gap: 2 }}>
                    <Pressable hitSlop={8} onPress={() => changeDraft(d.key, -1)} style={st.step}>
                      <Text style={st.stepText}>−</Text>
                    </Pressable>
                    <Pressable hitSlop={8} onPress={() => changeDraft(d.key, 1)} style={st.step}>
                      <Text style={st.stepText}>+</Text>
                    </Pressable>
                  </Row>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {order.kots.length ? (
        <View style={{ gap: space.xs }}>
          <H2>Sent</H2>
          {order.kots.map((k) => (
            <View key={k.id} style={st.kot}>
              <Row style={{ justifyContent: "space-between" }}>
                <Text style={[s.body, { fontWeight: "700" }]}>
                  KOT {k.number} · {k.station}
                </Text>
                <Badge text={kotStatusLabel[k.status]} tone={kotTone(k.status)} />
              </Row>
              {order.lines.filter((l) => l.kotId === k.id).map(lineRow)}
              {k.status === "ready" && open ? (
                <Button title="Mark served" variant="secondary" loading={busy === "served"} onPress={() => markServed(k.id)} />
              ) : null}
            </View>
          ))}
        </View>
      ) : null}

      {order.type === "online" && order.online ? (
        <View style={{ gap: space.xs }}>
          <H2>Online</H2>
          <Muted>
            {order.online.platform} · {order.online.platformOrderId} · {order.online.paymentMethod}
          </Muted>
          {order.online.rider?.name ? (
            <Muted>
              Rider: {order.online.rider.name} {order.online.rider.phone} ({order.online.rider.status})
            </Muted>
          ) : null}
          <Muted>Update this order from the Online tab.</Muted>
        </View>
      ) : null}

      {order.customer?.name || order.customer?.phone || order.customer?.address ? (
        <Muted>
          {[order.customer.name, order.customer.phone, order.customer.address].filter(Boolean).join(" · ")}
        </Muted>
      ) : null}
      {order.note ? <Text style={st.note}>Note: {order.note}</Text> : null}

      <View style={st.totals}>
        <Row style={{ justifyContent: "space-between" }}>
          <Muted>Subtotal</Muted>
          <Text style={s.body}>{m(order.subtotal)}</Text>
        </Row>
        {order.discount ? (
          <Row style={{ justifyContent: "space-between" }}>
            <Muted>Discount ({formatPercentBps(order.discountBps)})</Muted>
            <Text style={s.body}>−{m(order.discount)}</Text>
          </Row>
        ) : null}
        <Row style={{ justifyContent: "space-between" }}>
          <Muted>Tax</Muted>
          <Text style={s.body}>{m(order.tax)}</Text>
        </Row>
        <Row style={{ justifyContent: "space-between" }}>
          <Text style={[s.h2]}>Total</Text>
          <Text style={[s.h2]}>{m(order.total)}</Text>
        </Row>
        {draftTotal ? <Muted>+ about {m(draftTotal)} not saved yet</Muted> : null}
        {order.payments.map((p) => (
          <Row key={p.id} style={{ justifyContent: "space-between" }}>
            <Muted>
              {methodLabel[p.method]}
              {p.reference ? ` · ${p.reference}` : ""}
            </Muted>
            <Text style={s.body}>{m(p.amount)}</Text>
          </Row>
        ))}
        {order.change ? (
          <Row style={{ justifyContent: "space-between" }}>
            <Muted>Change</Muted>
            <Text style={s.body}>{m(order.change)}</Text>
          </Row>
        ) : null}
        {order.status === "billed" && order.paid ? (
          <Row style={{ justifyContent: "space-between" }}>
            <Text style={[s.body, { fontWeight: "700" }]}>Balance</Text>
            <Text style={[s.body, { fontWeight: "700" }]}>{m(order.balance)}</Text>
          </Row>
        ) : null}
        {order.cancelReason ? <Text style={{ color: colors.danger }}>Cancelled: {order.cancelReason}</Text> : null}
      </View>
    </>
  );

  const actions =
    order.type === "online" ? null : open ? (
      <View style={{ gap: space.sm }}>
        <Button
          big
          title={toSendCount ? `Send to kitchen (${toSendCount})` : "Send to kitchen"}
          disabled={!toSendCount}
          loading={busy === "send"}
          onPress={sendToKitchen}
        />
        <Row>
          <Button
            title={toSendCount ? "Bill (send first)" : "Bill"}
            variant="secondary"
            disabled={!!toSendCount || live.length === 0}
            loading={busy === "bill"}
            onPress={bill}
            style={{ flex: 1 }}
          />
          {order.type === "dine_in" ? <Button title="Move table" variant="secondary" onPress={startMove} style={{ flex: 1 }} /> : null}
        </Row>
        {isManager ? <Button title="Cancel order" variant="danger" loading={busy === "cancel"} onPress={() => setPrompt({ kind: "cancel" })} /> : null}
      </View>
    ) : order.status === "billed" ? (
      <View style={{ gap: space.sm }}>
        <Button big title={`Pay ${m(order.balance)}`} onPress={() => setPaying(true)} />
        {order.paid === 0 ? (
          <Row>
            <Button title="Reopen to add" variant="secondary" loading={busy === "reopen"} onPress={() => run("reopen", () => api.restaurant.reopen(sid, orderId), "Could not reopen")} style={{ flex: 1 }} />
            {isManager ? <Button title="Cancel order" variant="danger" onPress={() => setPrompt({ kind: "cancel" })} style={{ flex: 1 }} /> : null}
          </Row>
        ) : null}
      </View>
    ) : null;

  const promptProps =
    prompt?.kind === "discount"
      ? { title: "Bill", message: "Discount % (leave 0 for none)", initial: "0", keyboardType: "decimal-pad" as const }
      : prompt?.kind === "cancel"
        ? { title: "Cancel order", message: "Reason (kitchen tickets not started give their ingredients back)", initial: "", keyboardType: "default" as const }
        : { title: `Void ${prompt?.line?.name ?? ""}`, message: "Reason (ingredients stay used)", initial: "", keyboardType: "default" as const };

  const overlays = (
    <>
      <ItemSheet
        item={sheetItem}
        currency={currency}
        onClose={() => setSheetItem(null)}
        onAdd={(qty, note) => {
          if (sheetItem) add(sheetItem, qty, note);
          setSheetItem(null);
        }}
      />
      <PaySheet order={order} visible={paying} currency={currency} busy={busy === "pay"} onPay={pay} onClose={() => setPaying(false)} />
      <TablePicker
        visible={!!moving}
        tables={moving ?? []}
        onClose={() => setMoving(null)}
        onPick={(tableId) => {
          setMoving(null);
          run("move", () => api.restaurant.moveTable(sid, orderId, tableId), "Could not move");
        }}
      />
      <Prompt visible={!!prompt} {...promptProps} onCancel={() => setPrompt(null)} onSubmit={onPrompt} />
    </>
  );

  // Tablet / wide pane: menu left, order right.
  if (wide || !canAdd) {
    return (
      <View style={s.screen} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
        {header}
        <View style={{ flex: 1, flexDirection: wide && canAdd ? "row" : "column" }}>
          {canAdd ? <View style={{ flex: 1.2, borderRightWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>{menuPane}</View> : null}
          <ScrollView style={{ flex: 1 }} contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]}>
            {cartBody}
            {actions}
          </ScrollView>
        </View>
        {overlays}
      </View>
    );
  }

  // Phone: menu with a bar at the bottom; the order opens as a sheet.
  return (
    <View style={s.screen} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      {header}
      {menuPane}
      <Pressable onPress={() => setCartOpen(true)} style={st.bar}>
        <View style={{ flex: 1 }}>
          <Text style={st.barText}>
            {toSendCount ? `${toSendCount} to send` : `${live.length} item${live.length === 1 ? "" : "s"}`} · {m(order.total + draftTotal)}
          </Text>
          <Text style={[st.barText, { fontWeight: "400", fontSize: 13 }]}>Tap to view order, bill and pay</Text>
        </View>
        {toSendCount ? (
          <Button title="Send" variant="secondary" loading={busy === "send"} onPress={sendToKitchen} style={{ minWidth: 90 }} />
        ) : (
          <Text style={st.barText}>▲</Text>
        )}
      </Pressable>
      <Modal visible={cartOpen} animationType="slide" onRequestClose={() => setCartOpen(false)} supportedOrientations={["portrait", "landscape"]}>
        <SafeAreaView style={s.sheet}>
          <View style={s.sheetHeader}>
            <H2>{orderTitle(order)}</H2>
            <Button title="Add items" variant="ghost" onPress={() => setCartOpen(false)} />
          </View>
          <ScrollView contentContainerStyle={s.content}>
            {cartBody}
            {actions}
          </ScrollView>
          {/* Overlays must live inside this modal to show above it. */}
          {cartOpen ? overlays : null}
        </SafeAreaView>
      </Modal>
      {!cartOpen ? overlays : null}
    </View>
  );
}

const st = StyleSheet.create({
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    backgroundColor: colors.card,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  dish: { flexDirection: "row", alignItems: "center", gap: space.md },
  line: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingVertical: 4 },
  note: { fontSize: 14, color: colors.warning, fontStyle: "italic" },
  voided: { textDecorationLine: "line-through", color: colors.muted },
  x: { color: colors.danger, fontSize: 16, paddingHorizontal: 6 },
  step: { width: 36, height: 36, borderRadius: 18, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center" },
  stepText: { fontSize: 20, color: colors.primary, fontWeight: "700" },
  kot: { borderWidth: 1, borderColor: colors.border, borderRadius: radius, padding: space.md, gap: space.xs, backgroundColor: colors.card },
  totals: { gap: 4, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: space.sm },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    backgroundColor: colors.primary,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  barText: { color: colors.primaryText, fontSize: 17, fontWeight: "700" },
});
