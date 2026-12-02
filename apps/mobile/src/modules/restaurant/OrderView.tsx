// One restaurant order: the menu to add dishes (tap = 1; dishes with variants / add-ons, and long-press, open a sheet
// for options, quantity, note, course and seat) and the order itself with "To send" / guest (QR) lines / "Sent" (per
// KOT), send to kitchen (all or by course), bill, pay, void, move table, customer, split / merge, cancel. Voids of sent
// lines, discounts, cancel and reopen go through manager approval (useApproval). Payments include points, vouchers and
// UPI QR / card terminal (TakePayment); once paid: points earned and "Send bill"; the bill shows the e-invoice
// (IRN, ack, signed QR) when there is one. Adding lines and sending KOTs work
// offline: they queue in ./outbox.ts and replay when back online. Used as a full screen on phones
// (app/restaurant-order/[id].tsx) and as the right pane of Tables / Orders on tablets.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, FlatList, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router } from "expo-router";
import * as Crypto from "expo-crypto";
import {
  ApiError,
  type FloorTable,
  type GrowthSettings,
  type MenuItem,
  type OrderLine,
  type OrderLineInput,
  type RestaurantInvoice,
  type RestaurantOrder,
  type SplitInput,
} from "@pos/api-client";
import { api } from "../../api";
import { useStore } from "../../session";
import { hasRole } from "../../roles";
import { errorMessage, isTransient, showError } from "../../errors";
import { formatDateTime, formatMoney, formatPercentBps, formatQty } from "../../format";
import { Prompt } from "../../Prompt";
import { isApprovalCancelled, useApproval } from "../../approval";
import { CustomerPicker } from "../../CustomerPicker";
import { QrView } from "../../QrView";
import { Badge, Button, Center, H2, Loading, Muted, Row, s } from "../../ui";
import { RefundSheet } from "./RefundSheet";
import { colors, radius, space } from "../../theme";
import {
  choiceDetail,
  choicePrice,
  FoodDot,
  ItemSheet,
  needsOptions,
  OrderPicker,
  OutboxNotice,
  PaySheet,
  SplitDialog,
  TablePicker,
  type LineChoice,
  type PaymentChoice,
} from "./components";
import { isAvailable, outletPrice, useMenu } from "./menu";
import { enqueue, hasQueued, localOrder, onRestaurantSynced, orderIdOf, startRestaurantOutbox, useRestaurantOutbox } from "./outbox";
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
  /** Variant, add-ons, course, seat in words. */
  detail: string;
  quantity: number;
  note: string;
  unitPrice: number;
  variantId?: string;
  addons: string[];
  course: number;
  seat: number;
}

const SAVE_AFTER_MS = 1500;
const WIDE = 760;

/** Sold on this order's channel ([] = every channel). */
const soldOn = (i: MenuItem, type: RestaurantOrder["type"]) => {
  const ch = i.outlet?.channels ?? [];
  return ch.length === 0 || (ch as string[]).includes(type);
};

/** "Extra cheese, Mint dip · Course 2 · Seat 3" */
const lineDetail = (l: OrderLine) =>
  [l.modifiers.map((x) => x.name).join(", "), l.course ? `Course ${l.course}` : "", l.seat ? `Seat ${l.seat}` : ""].filter(Boolean).join(" · ");

export function OrderView({
  orderId,
  onClosed,
  onChanged,
  onOpenOrder,
}: {
  orderId: string;
  onClosed?: () => void;
  onChanged?: (o: RestaurantOrder) => void;
  /** Open another order (a split check). Default: the full-screen order. */
  onOpenOrder?: (id: string) => void;
}) {
  const { store, roles, currency, business } = useStore();
  const sid = store.id;
  const m = (n: number) => formatMoney(n, currency);
  const mayDiscount = hasRole(roles, "biller", "manager");
  const approve = useApproval();

  const [order, setOrderState] = useState<RestaurantOrder | null>(null);
  /** The order was opened offline and the server doesn't have it yet. */
  const [local, setLocal] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const { menu, error: menuError, reload: reloadMenu } = useMenu(sid, store.businessId);
  const [width, setWidth] = useState(0);
  const wide = width >= WIDE;

  useEffect(() => startRestaurantOutbox(), []);
  const queued = useRestaurantOutbox(sid).filter((e) => orderIdOf(e.action) === orderId);
  const queuedLines = queued.flatMap((e) => (e.action.kind === "addLines" ? e.action.preview : []));
  const queuedSends = queued.filter((e) => e.action.kind === "sendKOT").length;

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
    // Line IDs are made here, so a retry (now or from the offline queue) adds nothing twice.
    const lines: (OrderLineInput & { id: string })[] = batch.map((d) => ({
      id: Crypto.randomUUID(),
      itemId: d.itemId,
      quantity: d.quantity,
      ...(d.note ? { note: d.note } : {}),
      ...(d.variantId ? { variantId: d.variantId } : {}),
      ...(d.addons.length ? { addons: d.addons } : {}),
      ...(d.course ? { course: d.course } : {}),
      ...(d.seat ? { seat: d.seat } : {}),
    }));
    const queue = async () => {
      await enqueue(sid, {
        kind: "addLines",
        orderId,
        lines,
        preview: batch.map((d) => ({ name: d.name, quantity: d.quantity, unitPrice: d.unitPrice, detail: d.detail, course: d.course })),
      });
      setSaveError(null);
      return null;
    };
    try {
      // Earlier actions on this order are still queued: stay behind them.
      if (hasQueued(sid, orderId)) return await queue();
      const o = await api.restaurant.addLines(sid, orderId, lines);
      setOrder(o);
      setSaveError(null);
      return o;
    } catch (e) {
      if (isTransient(e)) return queue();
      // Keep them so nothing tapped in is lost; Send tries again.
      const merged = [...batch, ...draftRef.current];
      draftRef.current = merged;
      setDraftState(merged);
      setSaveError(errorMessage(e));
      reloadMenu(); // e.g. a dish was switched off meanwhile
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
      setLocal(false);
      setLoadError(null);
    } catch (e) {
      // Opened offline: show what the device knows until the queue reaches the server.
      const stub = localOrder(sid, orderId);
      if (stub && (isTransient(e) || (e instanceof ApiError && e.status === 404))) {
        setOrder(stub);
        setLocal(true);
        setLoadError(null);
        return;
      }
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
  // A queued action for this order reached the server.
  useEffect(
    () =>
      onRestaurantSynced((id, o) => {
        if (id !== orderId) return;
        if (o && o.id === orderId) {
          setOrder(o);
          setLocal(false);
        } else load();
      }),
    [orderId, load, setOrder],
  );

  // Loyalty and payment settings for the pay sheet (staff can read them; without them points / QR are not offered).
  useEffect(() => {
    let live = true;
    api.growthSettings(store.businessId).then(
      (g) => live && setGrowth(g),
      () => live && setGrowth(null),
    );
    return () => {
      live = false;
    };
  }, [store.businessId]);

  // The printed bill's e-invoice (IRN, ack, signed QR), once there is an invoice number.
  const invoiceKey = order && order.invoiceNo ? `${order.id}:${order.status}:${order.paid}` : "";
  useEffect(() => {
    if (!invoiceKey) return setInvoice(null);
    let live = true;
    api.restaurant.invoice(sid, orderId).then(
      (i) => live && setInvoice(i),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [invoiceKey, sid, orderId]);

  // UI state
  const [q, setQ] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [sheetItem, setSheetItem] = useState<MenuItem | null>(null);
  const [last, setLast] = useState({ course: 0, seat: 0 });
  const [cartOpen, setCartOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [refunding, setRefunding] = useState(false);
  const [paying, setPaying] = useState(false);
  const [moving, setMoving] = useState<FloorTable[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [splitting, setSplitting] = useState(false);
  const [merging, setMerging] = useState<RestaurantOrder[] | null>(null);
  const [prompt, setPrompt] = useState<null | { kind: "discount" | "cancel" | "void" | "phone"; line?: OrderLine }>(null);
  const [growth, setGrowth] = useState<GrowthSettings | null>(null);
  const [invoice, setInvoice] = useState<RestaurantInvoice | null>(null);
  const payId = useRef(Crypto.randomUUID());

  const add = (item: MenuItem, c: LineChoice) => {
    if (!isAvailable(item)) return;
    const key = [item.id, c.variantId ?? "", [...c.addons].sort().join(","), c.course, c.seat, c.note].join("|");
    const cur = draftRef.current;
    const i = cur.findIndex((d) => d.key === key);
    const next =
      i >= 0
        ? cur.map((d, j) => (j === i ? { ...d, quantity: d.quantity + c.quantity } : d))
        : [
            ...cur,
            {
              key,
              itemId: item.id,
              name: item.name,
              detail: choiceDetail(item, c),
              quantity: c.quantity,
              note: c.note,
              unitPrice: choicePrice(item, c),
              variantId: c.variantId,
              addons: c.addons,
              course: c.course,
              seat: c.seat,
            },
          ];
    setDraft(next);
    scheduleFlush();
  };
  const tap = (item: MenuItem) =>
    needsOptions(item) ? setSheetItem(item) : add(item, { quantity: 1, note: "", addons: [], course: 0, seat: 0 });
  const changeDraft = (key: string, delta: number) => {
    setDraft(draftRef.current.map((d) => (d.key === key ? { ...d, quantity: d.quantity + delta } : d)).filter((d) => d.quantity > 0));
    scheduleFlush();
  };

  const run = async (label: string, f: () => Promise<RestaurantOrder | void | null>, errTitle: string): Promise<RestaurantOrder | undefined> => {
    setBusy(label);
    try {
      const o = (await f()) || undefined;
      if (o) setOrder(o);
      return o;
    } catch (e) {
      if (isApprovalCancelled(e)) return;
      if (e instanceof ApiError && e.status === 409 && e.body.field === "shift") Alert.alert("Open a shift first", e.body.message || undefined);
      // Short of points, unknown / used-up voucher: the server's own words.
      else if (e instanceof ApiError && (e.body.field === "points" || e.body.field === "voucherCode") && e.body.message) Alert.alert(errTitle, e.body.message);
      else showError(e, errTitle);
      load();
    } finally {
      setBusy(null);
    }
  };

  /** Sends to the kitchen: every new line, or one course. Offline (or behind queued actions) it queues. */
  const send = (course?: number) =>
    run(
      course ? `send${course}` : "send",
      async () => {
        await flush();
        const requestId = Crypto.randomUUID();
        const queue = () => enqueue(sid, { kind: "sendKOT", orderId, ...(course ? { course } : {}), requestId });
        if (hasQueued(sid, orderId)) return queue();
        try {
          return await api.restaurant.sendKOT(sid, orderId, { ...(course ? { course } : {}), requestId });
        } catch (e) {
          if (isTransient(e)) return queue();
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
        return approve((pin) => api.restaurant.bill(sid, orderId, discountBps, pin), `A ${formatPercentBps(discountBps)} discount`);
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

  const pay = async (p: PaymentChoice) => {
    const o = await run(
      "pay",
      async () => {
        try {
          // The client id makes a retry after a lost answer a no-op; a new one after any answer.
          const r = await api.restaurant.pay(sid, orderId, { ...p, id: payId.current });
          payId.current = Crypto.randomUUID();
          return r;
        } catch (e) {
          if (e instanceof ApiError) payId.current = Crypto.randomUUID();
          throw e;
        }
      },
      "Payment failed",
    );
    if (o && o.status === "paid") {
      setPaying(false);
      // Stay on the order: points earned and "Send bill" are shown; Done closes it.
      Alert.alert("Paid", o.change ? `Give change: ${m(o.change)}` : `${orderTitle(o)} is closed.`);
    }
  };

  /** "Send bill" by message: to the linked customer, or to a phone typed for a walk-in. */
  const sendBill = async (phone?: string) => {
    if (!order) return;
    setBusy("receipt");
    try {
      const rec = await api.sendReceipt(sid, {
        ...(order.customerId ? { customerId: order.customerId } : { phone }),
        refModule: "restaurant",
        refId: order.id,
        refNo: order.invoiceNo,
        total: order.total,
        requested: true,
      });
      if (rec.status === "sent") Alert.alert("Bill sent", `Sent to ${rec.recipient}.`);
      else Alert.alert(rec.status === "skipped" ? "Not sent" : "Could not send the bill", rec.error || undefined);
    } catch (e) {
      showError(e, "Could not send the bill");
    } finally {
      setBusy(null);
    }
  };

  const voidLine = (line: OrderLine) => {
    if (line.kotId) {
      setPrompt({ kind: "void", line });
      return;
    }
    Alert.alert(`Remove ${line.name}?`, undefined, [
      { text: "Keep", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => run("void", () => api.restaurant.voidLine(sid, orderId, line.id), "Could not remove") },
    ]);
  };

  const review = (accept: string[], reject: string[]) =>
    run("guest", () => api.restaurant.reviewGuestLines(sid, orderId, { accept, reject }), "Could not update the guest order");

  const startMove = async () => {
    try {
      setMoving(await api.restaurant.floor(sid));
    } catch (e) {
      showError(e);
    }
  };

  const startMerge = async () => {
    try {
      const page = await api.restaurant.orders(sid, { status: "running", limit: 100 });
      setMerging(page.items.filter((o) => o.id !== orderId && o.status === "open" && o.type !== "online"));
    } catch (e) {
      showError(e);
    }
  };

  const doSplit = (input: SplitInput) =>
    run(
      "split",
      async () => {
        await flush();
        const [self] = await api.restaurant.split(sid, orderId, input);
        setSplitting(false);
        return self;
      },
      "Could not split",
    );

  const openOther = (id: string) => {
    setCartOpen(false);
    if (onOpenOrder) onOpenOrder(id);
    else router.push(`/restaurant-order/${id}`);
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
    } else if (p.kind === "phone") {
      const phone = text.trim();
      if (phone) sendBill(phone);
    } else if (p.kind === "cancel") {
      const reason = text.trim();
      if (!reason) return Alert.alert("Cancel order", "A reason is required.");
      run("cancel", () => approve((pin) => api.restaurant.cancel(sid, orderId, reason, pin), "Cancelling the order"), "Could not cancel").then((o) => {
        if (o) onClosed?.();
      });
    } else if (p.kind === "void" && p.line) {
      const reason = text.trim();
      const line = p.line;
      if (!reason) return Alert.alert("Void", "A reason is required for items the kitchen already has.");
      run("void", () => approve((pin) => api.restaurant.voidLine(sid, orderId, line.id, reason, pin), `Void ${line.name}`), "Could not void");
    }
  };

  // Menu filtering: only dishes available now and sold on this order's channel.
  const orderType = order?.type;
  const items = useMemo(() => {
    const all = (menu?.items ?? []).filter((i) => isAvailable(i) && (!orderType || soldOn(i, orderType)));
    const needle = q.trim().toLowerCase();
    return all.filter(
      (i) =>
        (category === "all" || (i.categoryId ?? "none") === category) &&
        (!needle || i.name.toLowerCase().includes(needle) || i.shortCode.toLowerCase().startsWith(needle)),
    );
  }, [menu, q, category, orderType]);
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
  const unpaid = (open || order.status === "billed") && order.paid === 0 && !local;
  const live = order.lines.filter((l) => !l.voided);
  const guestWaiting = live.filter((l) => l.guest && !l.accepted && !l.kotId);
  const unsent = live.filter((l) => !l.kotId && !(l.guest && !l.accepted));
  // Queued lines go out with a queued send; until one is queued they still count as "to send".
  const pendingQueued = queuedSends ? 0 : queuedLines.length;
  const toSendCount = unsent.length + draft.length + saving.length + pendingQueued;
  const draftTotal = [...draft, ...saving].reduce((a, d) => a + d.unitPrice * d.quantity, 0) + queuedLines.reduce((a, d) => a + d.unitPrice * d.quantity, 0);
  const courses = [
    ...new Set([...unsent.map((l) => l.course), ...draft.map((d) => d.course), ...saving.map((d) => d.course), ...(pendingQueued ? queuedLines.map((d) => d.course) : [])]),
  ]
    .filter((c) => c > 0)
    .sort((a, b) => a - b);

  const header = (
    <View style={st.header}>
      <View style={{ flex: 1 }}>
        <Text style={s.h2} numberOfLines={1}>
          {orderTitle(order)}
        </Text>
        <Muted>
          {local ? "Not synced yet" : `#${order.number}`} · {orderTypeLabel[order.type]}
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
        ListEmptyComponent={menu ? <Muted>{q ? "No dish matches." : "Nothing on the menu is available for this order now."}</Muted> : <Loading />}
        contentContainerStyle={{ paddingBottom: space.xl }}
        renderItem={({ item }) => {
          const left = item.outlet?.portionsLeft;
          const inCart = draftQty.get(item.id);
          return (
            <Pressable
              onPress={() => tap(item)}
              onLongPress={() => setSheetItem(item)}
              delayLongPress={350}
              style={({ pressed }) => [s.listItem, st.dish, pressed && { backgroundColor: colors.chip }]}
            >
              <FoodDot type={item.foodType} />
              <View style={{ flex: 1 }}>
                <Text style={s.body} numberOfLines={2}>
                  {item.name}
                </Text>
                <Row>
                  {item.shortCode ? <Muted>{item.shortCode}</Muted> : null}
                  {needsOptions(item) ? <Muted>Options</Muted> : null}
                  {left != null && left <= 5 ? <Badge text={`${left} left`} tone="warning" /> : null}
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

  const lineText = (l: OrderLine) => {
    const detail = lineDetail(l);
    return (
      <View style={{ flex: 1 }}>
        <Text style={[s.body, l.voided && st.voided]}>
          {formatQty(l.quantity)} × {l.name}
        </Text>
        {detail ? <Muted>{detail}</Muted> : null}
        {l.parts.length ? <Muted>With {l.parts.map((p) => `${formatQty(p.quantity)} × ${p.name}`).join(", ")}</Muted> : null}
        {l.note ? <Text style={st.note}>“{l.note}”</Text> : null}
        {l.voided ? <Muted>Void{l.voidReason ? `: ${l.voidReason}` : ""}</Muted> : null}
      </View>
    );
  };

  const lineRow = (l: OrderLine) => (
    <Pressable key={l.id} disabled={l.voided || !open || local} onLongPress={() => voidLine(l)} onPress={() => !l.kotId && voidLine(l)} style={st.line}>
      {lineText(l)}
      <Text style={[s.body, l.voided && st.voided]}>{m(l.amount)}</Text>
      {open && !local && !l.voided ? <Text style={st.x}>✕</Text> : null}
    </Pressable>
  );

  const row = (label: string, value: string, bold = false) => (
    <Row style={{ justifyContent: "space-between" }}>
      {bold ? <Text style={[s.body, { fontWeight: "700" }]}>{label}</Text> : <Muted>{label}</Muted>}
      <Text style={[s.body, bold && { fontWeight: "700" }]}>{value}</Text>
    </Row>
  );

  const sendButtons = courses.length ? (
    <View style={{ gap: space.sm }}>
      <View style={s.chips}>
        {courses.map((c) => (
          <Button key={c} title={`Send course ${c}`} variant="secondary" disabled={!toSendCount} loading={busy === `send${c}`} onPress={() => send(c)} />
        ))}
      </View>
      <Button big title={`Send all (${toSendCount})`} disabled={!toSendCount} loading={busy === "send"} onPress={() => send()} />
    </View>
  ) : (
    <Button big title={toSendCount ? `Send to kitchen (${toSendCount})` : "Send to kitchen"} disabled={!toSendCount} loading={busy === "send"} onPress={() => send()} />
  );

  const cartBody = (
    <>
      {local ? <Text style={{ color: colors.warning }}>Opened offline. It reaches the server and the kitchen once the device is back online.</Text> : null}
      {saveError ? <Text style={{ color: colors.danger }}>Not saved yet: {saveError}</Text> : null}

      {guestWaiting.length ? (
        <View style={{ gap: space.xs }}>
          <Row style={{ justifyContent: "space-between" }}>
            <H2>Guest order</H2>
            {guestWaiting.length > 1 ? (
              <Button title="Accept all" variant="secondary" loading={busy === "guest"} onPress={() => review(guestWaiting.map((l) => l.id), [])} />
            ) : null}
          </Row>
          {guestWaiting.map((l) => (
            <View key={l.id} style={st.line}>
              <View style={{ flex: 1 }}>
                {lineText(l)}
                <Badge text="Guest – waiting" tone="warning" />
              </View>
              <Text style={s.body}>{m(l.amount)}</Text>
              <View style={{ gap: 4 }}>
                <Button title="Accept" variant="secondary" disabled={busy === "guest"} onPress={() => review([l.id], [])} />
                <Button title="Reject" variant="ghost" disabled={busy === "guest"} onPress={() => review([], [l.id])} />
              </View>
            </View>
          ))}
        </View>
      ) : null}

      {canAdd || unsent.length || queuedLines.length ? (
        <View style={{ gap: space.xs }}>
          <Row style={{ justifyContent: "space-between" }}>
            <H2>To send</H2>
            {toSendCount ? <Badge text={String(toSendCount)} tone="warning" /> : null}
          </Row>
          {toSendCount === 0 && !queuedLines.length ? <Muted>Tap dishes to add them. Long-press for quantity, a note, course and seat.</Muted> : null}
          {unsent.map(lineRow)}
          {queuedLines.map((d, i) => (
            <View key={`q${i}`} style={st.line}>
              <View style={{ flex: 1 }}>
                <Text style={s.body}>
                  {formatQty(d.quantity)} × {d.name}
                </Text>
                {d.detail ? <Muted>{d.detail}</Muted> : null}
                <Muted>{queuedSends ? "Waiting to sync, then to the kitchen" : "Waiting to sync"}</Muted>
              </View>
              <Text style={s.body}>{m(d.unitPrice * d.quantity)}</Text>
            </View>
          ))}
          {[...saving, ...draft].map((d) => {
            const isSaving = saving.includes(d);
            return (
              <View key={d.key + (isSaving ? "-s" : "")} style={st.line}>
                <View style={{ flex: 1 }}>
                  <Text style={s.body}>
                    {formatQty(d.quantity)} × {d.name}
                  </Text>
                  {d.detail ? <Muted>{d.detail}</Muted> : null}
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

      {order.checks.length ? (
        <View style={{ gap: space.xs }}>
          <H2>Checks</H2>
          {order.checks.map((c) => (
            <Pressable key={c.id} onPress={() => openOther(c.id)} style={({ pressed }) => [st.kot, pressed && { backgroundColor: colors.chip }]}>
              <Row style={{ justifyContent: "space-between" }}>
                <Text style={[s.body, { fontWeight: "700" }]}>{c.orderNo || `#${c.number}`}</Text>
                <Badge text={orderStatusLabel[c.status]} tone={c.status === "paid" ? "success" : c.status === "billed" ? "warning" : "neutral"} />
              </Row>
              <Muted>
                {m(c.total)}
                {c.paid ? ` · paid ${m(c.paid)}` : ""} · tap to open
              </Muted>
            </Pressable>
          ))}
        </View>
      ) : null}
      {order.parentId ? (
        <Pressable onPress={() => openOther(order.parentId!)}>
          <Muted>A check split off another order · tap to open it</Muted>
        </Pressable>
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
        <View>
          <Muted>{[order.customer.name, order.customer.phone, order.customer.address].filter(Boolean).join(" · ")}</Muted>
          {order.customer.taxId ? (
            <Muted>
              {business?.taxIdLabel || "Tax ID"}: {order.customer.taxId}
            </Muted>
          ) : null}
        </View>
      ) : null}
      {order.note ? <Text style={st.note}>Note: {order.note}</Text> : null}

      <View style={st.totals}>
        {order.invoiceNo ? <Muted>Invoice {order.invoiceNo}</Muted> : null}
        {invoice?.eInvoice ? (
          <View style={{ gap: 2, alignItems: "flex-start" }}>
            {invoice.eInvoice.status === "failed" ? (
              <Text style={{ color: colors.danger }}>E-invoice failed{invoice.eInvoice.error ? `: ${invoice.eInvoice.error}` : ""}</Text>
            ) : (
              <>
                {invoice.eInvoice.irn ? <Muted>IRN {invoice.eInvoice.irn}</Muted> : null}
                {invoice.eInvoice.ackNo ? (
                  <Muted>
                    Ack {invoice.eInvoice.ackNo}
                    {invoice.eInvoice.ackDate ? ` · ${formatDateTime(invoice.eInvoice.ackDate)}` : ""}
                  </Muted>
                ) : null}
                {invoice.eInvoice.status === "cancelled" ? <Badge text="E-invoice cancelled" tone="danger" /> : null}
                {invoice.eInvoice.signedQr ? <QrView text={invoice.eInvoice.signedQr} size={180} /> : null}
              </>
            )}
          </View>
        ) : null}
        {row("Subtotal", m(order.subtotal))}
        {order.discount ? row(`Discount (${formatPercentBps(order.discountBps)})`, `−${m(order.discount)}`) : null}
        {order.charges.map((c) => (
          <Row key={c.kind + c.name} style={{ justifyContent: "space-between" }}>
            <Muted>
              {c.name}
              {c.kind === "service" && c.rateBps ? ` (${formatPercentBps(c.rateBps)})` : ""}
            </Muted>
            <Row>
              {c.kind === "service" && mayDiscount && unpaid ? (
                <Pressable hitSlop={8} disabled={busy === "service"} onPress={() => run("service", () => api.restaurant.setServiceCharge(sid, orderId, 0), "Could not remove the service charge")}>
                  <Text style={{ color: colors.danger, fontSize: 14 }}>Remove service charge</Text>
                </Pressable>
              ) : null}
              <Text style={s.body}>{m(c.taxable)}</Text>
            </Row>
          </Row>
        ))}
        {order.taxSummary.length
          ? order.taxSummary.map((t) => <View key={t.name + t.rateBps}>{row(`${t.name} ${formatPercentBps(t.rateBps)}`, m(t.amount))}</View>)
          : row("Tax", m(order.tax))}
        {order.roundOff ? row("Round off", `${order.roundOff > 0 ? "+" : "−"}${m(Math.abs(order.roundOff))}`) : null}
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
              {p.tip ? ` · tip ${m(p.tip)}` : ""}
            </Muted>
            <Text style={s.body}>{m(p.amount)}</Text>
          </Row>
        ))}
        {order.change ? row("Change", m(order.change)) : null}
        {order.tips ? row("Tips", m(order.tips)) : null}
        {order.status === "billed" && order.paid ? row("Balance", m(order.balance), true) : null}
        {order.cancelReason ? <Text style={{ color: colors.danger }}>Cancelled: {order.cancelReason}</Text> : null}
      </View>
    </>
  );

  const customerButton =
    unpaid && order.type !== "online" ? (
      <Row>
        <Button title={order.customerId ? `Customer: ${order.customer.name}` : "Link customer"} variant="secondary" onPress={() => setPicking(true)} style={{ flex: 1 }} />
        {order.customerId ? (
          <Button title="Unlink" variant="ghost" loading={busy === "customer"} onPress={() => run("customer", () => api.restaurant.setOrderCustomer(sid, orderId, ""), "Could not unlink")} />
        ) : null}
      </Row>
    ) : null;

  const actions =
    order.type === "online" ? null : local ? (
      <View style={{ gap: space.sm }}>{sendButtons}</View>
    ) : open ? (
      <View style={{ gap: space.sm }}>
        {sendButtons}
        <Row>
          <Button
            title={toSendCount ? "Bill (send first)" : "Bill"}
            variant="secondary"
            disabled={!!toSendCount || guestWaiting.length > 0 || live.length === 0}
            loading={busy === "bill"}
            onPress={bill}
            style={{ flex: 1 }}
          />
          {order.type === "dine_in" ? <Button title="Move table" variant="secondary" onPress={startMove} style={{ flex: 1 }} /> : null}
        </Row>
        {customerButton}
        <Row>
          <Button title="Split bill" variant="secondary" disabled={live.length === 0} onPress={() => setSplitting(true)} style={{ flex: 1 }} />
          <Button title="Merge order" variant="secondary" loading={busy === "merge"} onPress={startMerge} style={{ flex: 1 }} />
        </Row>
        <Button title="Cancel order" variant="danger" loading={busy === "cancel"} onPress={() => setPrompt({ kind: "cancel" })} />
      </View>
    ) : order.status === "billed" ? (
      <View style={{ gap: space.sm }}>
        <Button big title={`Pay ${m(order.balance)}`} onPress={() => setPaying(true)} />
        {customerButton}
        {order.paid === 0 ? (
          <>
            <Button title="Split bill" variant="secondary" onPress={() => setSplitting(true)} />
            <Row>
              <Button
                title="Reopen to add"
                variant="secondary"
                loading={busy === "reopen"}
                onPress={() => run("reopen", () => approve((pin) => api.restaurant.reopen(sid, orderId, undefined, pin), "Reopening the bill"), "Could not reopen")}
                style={{ flex: 1 }}
              />
              <Button title="Cancel order" variant="danger" onPress={() => setPrompt({ kind: "cancel" })} style={{ flex: 1 }} />
            </Row>
          </>
        ) : null}
      </View>
    ) : order.status === "paid" ? (
      <View style={{ gap: space.sm }}>
        {order.pointsEarned > 0 ? (
          <Text style={[s.body, { color: colors.success, fontWeight: "700" }]}>
            {order.customer.name || "The customer"} earned {order.pointsEarned} point{order.pointsEarned === 1 ? "" : "s"}
          </Text>
        ) : null}
        <Button
          title="Send bill"
          variant="secondary"
          loading={busy === "receipt"}
          onPress={() => (order.customerId ? sendBill() : setPrompt({ kind: "phone" }))}
        />
        {order.refunds.map((r) => (
          <Muted key={r.id}>
            {r.creditNoteNo} · {m(r.amount)} refunded · {r.reason}
          </Muted>
        ))}
        {mayDiscount && order.refunded < order.total ? (
          <Button title="Refund…" variant="danger" onPress={() => setRefunding(true)} />
        ) : null}
        <RefundSheet
          order={order}
          visible={refunding}
          onClose={() => setRefunding(false)}
          onDone={(r) => {
            setRefunding(false);
            Alert.alert(r.creditNoteNo, `${m(r.amount)} refunded${r.voucherCode ? ` · voucher ${r.voucherCode}` : ""}`);
            load();
          }}
        />
        {onClosed ? <Button big title="Done" onPress={onClosed} /> : null}
      </View>
    ) : null;

  const promptProps =
    prompt?.kind === "discount"
      ? { title: "Bill", message: "Discount % (leave 0 for none)", initial: "0", keyboardType: "decimal-pad" as const }
      : prompt?.kind === "phone"
        ? { title: "Send bill", message: "Customer's phone number", initial: order.customer.phone, keyboardType: "default" as const }
      : prompt?.kind === "cancel"
        ? { title: "Cancel order", message: "Reason (kitchen tickets not started give their ingredients back)", initial: "", keyboardType: "default" as const }
        : { title: `Void ${prompt?.line?.name ?? ""}`, message: "Reason (ingredients stay used)", initial: "", keyboardType: "default" as const };

  const overlays = (
    <>
      <ItemSheet
        item={sheetItem}
        currency={currency}
        initialCourse={last.course}
        initialSeat={last.seat}
        onClose={() => setSheetItem(null)}
        onAdd={(c) => {
          if (sheetItem) add(sheetItem, c);
          setLast({ course: c.course, seat: c.seat });
          setSheetItem(null);
        }}
      />
      <PaySheet order={order} visible={paying} currency={currency} busy={busy === "pay"} growth={growth} onPay={pay} onClose={() => setPaying(false)} />
      <TablePicker
        visible={!!moving}
        tables={moving ?? []}
        onClose={() => setMoving(null)}
        onPick={(tableId) => {
          setMoving(null);
          run("move", () => api.restaurant.moveTable(sid, orderId, tableId), "Could not move");
        }}
      />
      <CustomerPicker
        visible={picking}
        onClose={() => setPicking(false)}
        onPick={(c) => {
          setPicking(false);
          run("customer", () => api.restaurant.setOrderCustomer(sid, orderId, c.id), "Could not link the customer");
        }}
      />
      <SplitDialog visible={splitting} busy={busy === "split"} onSplit={doSplit} onClose={() => setSplitting(false)} />
      <OrderPicker
        visible={!!merging}
        orders={merging ?? []}
        currency={currency}
        title={`Merge into ${orderTitle(order)}`}
        onClose={() => setMerging(null)}
        onPick={(other) => {
          setMerging(null);
          Alert.alert(`Merge ${orderTitle(other)}?`, `Its items and tickets move to ${orderTitle(order)}.`, [
            { text: "Cancel", style: "cancel" },
            { text: "Merge", onPress: () => run("merge", () => api.restaurant.merge(sid, orderId, other.id), "Could not merge") },
          ]);
        }}
      />
      <Prompt visible={!!prompt} {...promptProps} onCancel={() => setPrompt(null)} onSubmit={onPrompt} />
    </>
  );

  const notice = queued.length ? (
    <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
      <OutboxNotice storeId={sid} />
    </View>
  ) : null;

  // Tablet / wide pane: menu left, order right.
  if (wide || !canAdd) {
    return (
      <View style={s.screen} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
        {header}
        {notice}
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
      {notice}
      {menuPane}
      <Pressable onPress={() => setCartOpen(true)} style={st.bar}>
        <View style={{ flex: 1 }}>
          <Text style={st.barText}>
            {toSendCount ? `${toSendCount} to send` : `${live.length} item${live.length === 1 ? "" : "s"}`} · {m(order.total + draftTotal)}
          </Text>
          <Text style={[st.barText, { fontWeight: "400", fontSize: 13 }]}>
            {guestWaiting.length ? `${guestWaiting.length} guest item${guestWaiting.length === 1 ? "" : "s"} waiting · ` : ""}Tap to view order, bill and pay
          </Text>
        </View>
        {toSendCount ? (
          <Button title="Send" variant="secondary" loading={busy === "send"} onPress={() => send()} style={{ minWidth: 90 }} />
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
            {queued.length ? <OutboxNotice storeId={sid} /> : null}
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
