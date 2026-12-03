// Small building blocks of the restaurant screens: veg/non-veg mark, covers picker, dish sheet (variant, add-ons,
// qty, note, course, seat), table picker, delivery details, the payment sheet, split / merge and the offline notice.
import { useEffect, useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { FloorTable, FoodType, GrowthSettings, MenuItem, PaymentMethod, RestaurantOrder, SplitInput } from "@pos/api-client";
import { hasCardTerminal, hasUpiQr } from "@pos/api-client";
import { formatMoney, formatQty, parseMoney, toMoneyInput } from "../../format";
import { Button, Chips, Field, H2, Muted, Row, s } from "../../ui";
import { TakePayment } from "../../TakePayment";
import { colors, radius, space } from "../../theme";
import { foodColor, methodLabel, orderTitle } from "./util";
import { discard, flushRestaurantOutbox, retryFailed, useRestaurantOutbox } from "./outbox";
import { outletPrice } from "./menu";

/** The Indian veg / non-veg mark: a coloured square with a dot. */
export function FoodDot({ type, size = 14 }: { type: FoodType; size?: number }) {
  const c = foodColor[type] ?? colors.muted;
  return (
    <View
      accessibilityLabel={type === "veg" ? "Veg" : type === "egg" ? "Egg" : "Non-veg"}
      style={{ width: size, height: size, borderWidth: 1.5, borderColor: c, alignItems: "center", justifyContent: "center", borderRadius: 2 }}
    >
      <View style={{ width: size / 2, height: size / 2, borderRadius: size / 4, backgroundColor: c }} />
    </View>
  );
}

/** Centered dialog box on a dimmed backdrop. */
export function Dialog({ visible, onClose, children }: { visible: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={st.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={st.box}>{children}</View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** "How many guests?" before opening a table. */
export function CoversPicker({
  table,
  onPick,
  onClose,
  busy,
}: {
  table: FloorTable["table"] | null;
  onPick: (covers: number) => void;
  onClose: () => void;
  busy: boolean;
}) {
  const max = Math.max(table?.seats ?? 4, 8);
  return (
    <Dialog visible={!!table} onClose={onClose}>
      <H2>{table?.name} · guests</H2>
      <Muted>{table ? `${table.seats} seats${table.area ? ` · ${table.area}` : ""}` : ""}</Muted>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
          <Pressable
            key={n}
            disabled={busy}
            onPress={() => onPick(n)}
            style={({ pressed }) => [st.cover, n === table?.seats && { borderColor: colors.primary }, pressed && { backgroundColor: colors.chip }]}
          >
            <Text style={{ fontSize: 22, fontWeight: "700", color: colors.text }}>{n}</Text>
          </Pressable>
        ))}
      </View>
      <Button title="Cancel" variant="ghost" onPress={onClose} />
    </Dialog>
  );
}

const QUICK_NOTES = ["Less spicy", "Extra spicy", "No onion", "No garlic", "Jain", "Parcel"];
const COURSES = ["0", "1", "2", "3"] as const;

/** What the waiter chose for a dish: quantity, note, variant, add-ons, course and seat. */
export interface LineChoice {
  quantity: number;
  note: string;
  variantId?: string;
  addons: string[];
  /** 0 = no course. */
  course: number;
  /** 0 = shared. */
  seat: number;
}

/** Tapping it must open the sheet: a variant has to be picked, or add-ons chosen. */
export const needsOptions = (i: MenuItem) => i.variants.length > 0 || i.addonGroups.length > 0;

/** Unit price with the variant and add-ons (the server's price wins; this is for the screen). */
export function choicePrice(item: MenuItem, c: Pick<LineChoice, "variantId" | "addons">): number {
  const v = item.variants.find((x) => x.id === c.variantId);
  const addons = item.addonGroups.flatMap((g) => g.addons).filter((a) => c.addons.includes(a.id));
  return (v ? v.price : outletPrice(item)) + addons.reduce((a, x) => a + x.price, 0);
}

/** "Half · Extra cheese · Course 2 · Seat 3" */
export function choiceDetail(item: MenuItem, c: Omit<LineChoice, "quantity" | "note">): string {
  const v = item.variants.find((x) => x.id === c.variantId);
  const addons = item.addonGroups.flatMap((g) => g.addons).filter((a) => c.addons.includes(a.id));
  return [v?.name, ...addons.map((a) => a.name), c.course ? `Course ${c.course}` : "", c.seat ? `Seat ${c.seat}` : ""]
    .filter(Boolean)
    .join(" · ");
}

/**
 * A dish's sheet (long-press, or a tap on a dish with variants / add-ons): variant (one must be picked), add-on groups
 * within their min/max, quantity, note for the kitchen, course and seat. Course and seat start from the last choice.
 */
export function ItemSheet({
  item,
  currency,
  initialCourse = 0,
  initialSeat = 0,
  onAdd,
  onClose,
}: {
  item: MenuItem | null;
  currency: string;
  initialCourse?: number;
  initialSeat?: number;
  onAdd: (c: LineChoice) => void;
  onClose: () => void;
}) {
  const [qty, setQty] = useState(1);
  const [note, setNote] = useState("");
  const [variantId, setVariantId] = useState<string | undefined>(undefined);
  const [addons, setAddons] = useState<string[]>([]);
  const [course, setCourse] = useState(0);
  const [seat, setSeat] = useState(0);
  useEffect(() => {
    if (item) {
      setQty(1);
      setNote("");
      setVariantId(item.variants.length === 1 ? item.variants[0].id : undefined);
      setAddons([]);
      setCourse(initialCourse);
      setSeat(initialSeat);
    }
    // Only when a new dish opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item]);
  const left = item?.outlet?.portionsLeft;
  const tooMany = left != null && qty > left;

  const toggleAddon = (groupIds: string[], max: number, id: string) =>
    setAddons((cur) => {
      if (cur.includes(id)) return cur.filter((x) => x !== id);
      const inGroup = cur.filter((x) => groupIds.includes(x));
      // One-of groups behave like radio buttons; otherwise stop at the maximum.
      if (max === 1) return [...cur.filter((x) => !groupIds.includes(x)), id];
      if (max > 0 && inGroup.length >= max) return cur;
      return [...cur, id];
    });
  const missing = item
    ? [
        ...(item.variants.length && !variantId ? ["a size"] : []),
        ...item.addonGroups
          .filter((g) => addons.filter((a) => g.addons.some((x) => x.id === a)).length < g.minSelect)
          .map((g) => g.name.toLowerCase()),
      ]
    : [];
  const unit = item ? choicePrice(item, { variantId, addons }) : 0;

  return (
    <Dialog visible={!!item} onClose={onClose}>
      {item ? (
        <>
          <Row>
            <FoodDot type={item.foodType} />
            <Text style={[s.h2, { flex: 1 }]}>{item.name}</Text>
            <Text style={s.body}>{formatMoney(unit, currency)}</Text>
          </Row>
          <ScrollView style={{ maxHeight: 440 }} contentContainerStyle={{ gap: space.md }} keyboardShouldPersistTaps="handled">
            {item.description ? <Muted>{item.description}</Muted> : null}
            {item.comboParts.length ? <Muted>With {item.comboParts.map((p) => `${formatQty(p.quantity)} × ${p.name}`).join(", ")}</Muted> : null}
            {item.variants.length ? (
              <View style={{ gap: space.xs }}>
                <Text style={s.label}>Choose one</Text>
                <View style={s.chips}>
                  {item.variants.map((v) => (
                    <Pressable
                      key={v.id}
                      onPress={() => setVariantId(v.id)}
                      style={[s.chip, v.id === variantId && { backgroundColor: colors.primary, borderColor: colors.primary }]}
                    >
                      <Text style={[s.chipText, { textTransform: "none" }, v.id === variantId && { color: colors.primaryText }]}>
                        {v.name} · {formatMoney(v.price, currency)}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null}
            {item.addonGroups.map((g) => {
              const ids = g.addons.map((a) => a.id);
              const rule =
                g.minSelect && g.minSelect === g.maxSelect
                  ? `pick ${g.minSelect}`
                  : g.minSelect
                    ? `pick ${g.minSelect}–${g.maxSelect || "any"}`
                    : g.maxSelect
                      ? `up to ${g.maxSelect}`
                      : "optional";
              return (
                <View key={g.id} style={{ gap: space.xs }}>
                  <Text style={s.label}>
                    {g.name} ({rule})
                  </Text>
                  <View style={s.chips}>
                    {g.addons.map((a) => {
                      const on = addons.includes(a.id);
                      return (
                        <Pressable
                          key={a.id}
                          onPress={() => toggleAddon(ids, g.maxSelect, a.id)}
                          style={[s.chip, on && { backgroundColor: colors.primary, borderColor: colors.primary }]}
                        >
                          <Text style={[s.chipText, { textTransform: "none" }, on && { color: colors.primaryText }]}>
                            {a.name}
                            {a.price ? ` +${formatMoney(a.price, currency)}` : ""}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              );
            })}
            <Row style={{ justifyContent: "center", gap: space.lg }}>
              <Button title="−" variant="secondary" onPress={() => setQty((q) => Math.max(1, q - 1))} style={{ width: 64 }} />
              <Text style={{ fontSize: 32, fontWeight: "800", minWidth: 60, textAlign: "center", color: colors.text }}>{qty}</Text>
              <Button title="+" variant="secondary" onPress={() => setQty((q) => q + 1)} style={{ width: 64 }} />
            </Row>
            {tooMany ? <Text style={{ color: colors.warning }}>Only {left} left.</Text> : null}
            <TextInput
              value={note}
              onChangeText={setNote}
              placeholder="Note for the kitchen (e.g. less spicy)"
              placeholderTextColor={colors.muted}
              style={s.input}
            />
            <View style={s.chips}>
              {QUICK_NOTES.map((n) => (
                <Pressable
                  key={n}
                  onPress={() => setNote((cur) => (cur.toLowerCase().includes(n.toLowerCase()) ? cur : cur ? `${cur}, ${n.toLowerCase()}` : n))}
                  style={[s.chip, { minHeight: 34 }]}
                >
                  <Text style={[s.chipText, { fontSize: 14, textTransform: "none" }]}>{n}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={s.label}>Course</Text>
            <Chips options={COURSES} value={String(course) as (typeof COURSES)[number]} onChange={(v) => setCourse(Number(v))} labels={{ "0": "None" }} />
            <Row style={{ justifyContent: "space-between" }}>
              <Text style={s.label}>Seat</Text>
              <Row>
                <Button title="−" variant="secondary" onPress={() => setSeat((n) => Math.max(0, n - 1))} style={{ width: 48 }} />
                <Text style={[s.body, { minWidth: 64, textAlign: "center", fontWeight: "700" }]}>{seat ? `Seat ${seat}` : "Shared"}</Text>
                <Button title="+" variant="secondary" onPress={() => setSeat((n) => Math.min(30, n + 1))} style={{ width: 48 }} />
              </Row>
            </Row>
          </ScrollView>
          {missing.length ? <Muted>Choose {missing.join(", ")}.</Muted> : null}
          <Row style={{ justifyContent: "flex-end" }}>
            <Button title="Cancel" variant="ghost" onPress={onClose} />
            <Button
              title={`Add ${qty}`}
              disabled={missing.length > 0}
              onPress={() => onAdd({ quantity: qty, note: note.trim(), variantId, addons, course, seat })}
              style={{ minWidth: 120 }}
            />
          </Row>
        </>
      ) : null}
    </Dialog>
  );
}

/** Pick a free table (move an order). */
export function TablePicker({
  visible,
  tables,
  onPick,
  onClose,
  title = "Move to table",
}: {
  visible: boolean;
  tables: FloorTable[];
  onPick: (tableId: string) => void;
  onClose: () => void;
  title?: string;
}) {
  const free = tables.filter((t) => !t.order && t.table.active);
  return (
    <Dialog visible={visible} onClose={onClose}>
      <H2>{title}</H2>
      <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {free.length === 0 ? <Muted>No free tables right now.</Muted> : null}
        {free.map((t) => (
          <Pressable key={t.table.id} onPress={() => onPick(t.table.id)} style={({ pressed }) => [st.tableChip, pressed && { backgroundColor: colors.chip }]}>
            <Text style={[s.body, { fontWeight: "700" }]}>{t.table.name}</Text>
            <Muted>
              {t.table.seats} seats{t.table.area ? ` · ${t.table.area}` : ""}
            </Muted>
          </Pressable>
        ))}
      </ScrollView>
      <Button title="Cancel" variant="ghost" onPress={onClose} />
    </Dialog>
  );
}

/** Takeaway / delivery: who it's for. */
export function CustomerSheet({
  type,
  onSubmit,
  onClose,
  busy,
}: {
  type: "takeaway" | "delivery" | null;
  onSubmit: (c: { name: string; phone: string; address: string }) => void;
  onClose: () => void;
  busy: boolean;
}) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  useEffect(() => {
    if (type) {
      setName("");
      setPhone("");
      setAddress("");
    }
  }, [type]);
  const delivery = type === "delivery";
  return (
    <Dialog visible={!!type} onClose={onClose}>
      <H2>{delivery ? "New delivery" : "New takeaway"}</H2>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 420 }}>
        <Field label={delivery ? "Customer name" : "Name (optional)"} value={name} onChangeText={setName} />
        <Field label={delivery ? "Phone" : "Phone (optional)"} value={phone} onChangeText={setPhone} keyboardType="phone-pad" />
        {delivery ? <Field label="Address" value={address} onChangeText={setAddress} multiline style={{ minHeight: 80, textAlignVertical: "top" }} /> : null}
      </ScrollView>
      <Row style={{ justifyContent: "flex-end" }}>
        <Button title="Cancel" variant="ghost" onPress={onClose} />
        <Button
          title="Open order"
          loading={busy}
          disabled={delivery && (!phone.trim() || !address.trim())}
          onPress={() => onSubmit({ name: name.trim(), phone: phone.trim(), address: address.trim() })}
          style={{ minWidth: 130 }}
        />
      </Row>
    </Dialog>
  );
}

const METHODS: PaymentMethod[] = ["cash", "card", "upi", "other"];

/** A payment as the order screen sends it (it adds the client id). */
export interface PaymentChoice {
  method: PaymentMethod;
  amount: number;
  tip?: number;
  reference?: string;
  /** method "voucher". */
  voucherCode?: string;
  /** Card / UPI taken with TakePayment (terminal or UPI QR). */
  intentId?: string;
}

/** Quick cash amounts: exact, then the next round notes. */
function quickCash(due: number, currency: string): number[] {
  const unit = parseMoney("1", currency);
  const out = new Set<number>([due]);
  for (const step of [10, 50, 100, 500, 2000]) {
    const v = Math.ceil(due / (step * unit)) * step * unit;
    if (v > due) out.add(v);
    if (out.size >= 4) break;
  }
  return [...out];
}

/**
 * Payments on a billed order, one at a time (split: card + cash…). Each one goes to the server straight away; the
 * order closes once paid in full. Only cash may be more than the balance (the server gives the change). "On account"
 * (the linked customer's credit) and "Points" (loyalty on) only when a customer is linked; "Voucher" takes a code.
 * With a UPI ID or a card terminal in the growth payment settings, "UPI QR" / "Card terminal" take the money through
 * TakePayment and the payment carries the intent. A tip goes on top of the amount (not with QR / terminal).
 */
export function PaySheet({
  order,
  visible,
  currency,
  busy,
  growth,
  onPay,
  onClose,
}: {
  order: RestaurantOrder;
  visible: boolean;
  currency: string;
  busy: boolean;
  /** Loyalty and payment settings; null while loading or when they can't be read. */
  growth: GrowthSettings | null;
  onPay: (p: PaymentChoice) => void;
  onClose: () => void;
}) {
  const m = (n: number) => formatMoney(n, currency);
  const balance = Math.max(0, order.balance);
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [amountText, setAmountText] = useState("");
  const [reference, setReference] = useState("");
  const [tipText, setTipText] = useState("");
  const [voucherCode, setVoucherCode] = useState("");
  const [taking, setTaking] = useState<"upi" | "card" | null>(null);
  const loyalty = growth?.loyalty.enabled ? growth.loyalty : null;
  const methods: PaymentMethod[] = [
    ...METHODS,
    ...(order.customerId ? (["account"] as const) : []),
    ...(order.customerId && loyalty ? (["points"] as const) : []),
    "voucher",
  ];
  const qr = method === "upi" && hasUpiQr(growth?.payments);
  const terminal = method === "card" && hasCardTerminal(growth?.payments);
  useEffect(() => {
    if (visible) {
      setAmountText(toMoneyInput(balance, currency));
      setReference("");
      setTipText("");
      setVoucherCode("");
    }
  }, [visible, balance, currency]);
  useEffect(() => {
    if (!methods.includes(method)) setMethod("cash");
  }, [methods, method]);
  const amount = parseMoney(amountText, currency);
  const tip = tipText.trim() ? parseMoney(tipText, currency) : 0;
  const tipValid = Number.isFinite(tip) && tip >= 0;
  const valid = Number.isFinite(amount) && amount > 0 && (method !== "voucher" || !!voucherCode.trim());
  const tooMuch = valid && method !== "cash" && amount > balance;
  const change = valid && method === "cash" ? Math.max(0, amount - balance) : 0;
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>Payment</H2>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </View>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
          <ScrollView contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
            <View style={{ alignItems: "center", paddingVertical: space.md }}>
              <Text style={s.muted}>{order.paid ? "Balance due" : "Total due"}</Text>
              <Text style={{ fontSize: 40, fontWeight: "800", color: colors.text }}>{m(balance)}</Text>
              {order.paid ? <Muted>Bill {m(order.total)} · paid {m(order.paid)}</Muted> : null}
            </View>
            {order.payments.map((p) => (
              <Row key={p.id} style={{ justifyContent: "space-between" }}>
                <Text style={s.body}>
                  {methodLabel[p.method]}
                  {p.reference ? ` · ${p.reference}` : ""}
                </Text>
                <Text style={s.body}>{m(p.amount)}</Text>
              </Row>
            ))}
            <Chips options={methods} value={method} onChange={setMethod} labels={{ upi: "UPI", account: methodLabel.account, points: "Points", voucher: "Voucher" }} />
            {method === "account" ? <Muted>Charged to {order.customer.name || "the customer"}'s account.</Muted> : null}
            {method === "points" && loyalty ? (
              <Muted>
                From {order.customer.name || "the customer"}'s points: 1 point = {m(loyalty.pointValue)}
                {loyalty.minRedeem ? `, at least ${loyalty.minRedeem} points` : ""}.
              </Muted>
            ) : null}
            {method === "voucher" ? (
              <TextInput
                value={voucherCode}
                onChangeText={setVoucherCode}
                placeholder="Voucher or store credit code"
                placeholderTextColor={colors.muted}
                autoCapitalize="characters"
                autoCorrect={false}
                style={s.input}
              />
            ) : null}
            <Text style={s.label}>{method === "cash" ? "Cash tendered" : "Amount"}</Text>
            <TextInput
              value={amountText}
              onChangeText={setAmountText}
              keyboardType="decimal-pad"
              selectTextOnFocus
              style={[s.input, { fontSize: 28, minHeight: 64, textAlign: "center" }]}
            />
            {tooMuch ? <Text style={{ color: colors.danger }}>Only cash can be more than the balance.</Text> : null}
            {method === "points" || method === "voucher" ? null : method === "cash" && balance > 0 ? (
              <View style={s.chips}>
                {quickCash(balance, currency).map((v) => (
                  <Button key={v} title={m(v)} variant="secondary" onPress={() => setAmountText(toMoneyInput(v, currency))} />
                ))}
              </View>
            ) : (
              <TextInput
                value={reference}
                onChangeText={setReference}
                placeholder="Reference / approval code (optional)"
                placeholderTextColor={colors.muted}
                style={s.input}
              />
            )}
            <TextInput
              value={tipText}
              onChangeText={setTipText}
              keyboardType="decimal-pad"
              placeholder="Tip (optional, on top)"
              placeholderTextColor={colors.muted}
              style={s.input}
            />
            {!tipValid ? <Text style={{ color: colors.danger }}>Enter a valid tip.</Text> : null}
            {change > 0 ? (
              <View style={{ alignItems: "center", padding: space.md, backgroundColor: colors.successBg, borderRadius: radius }}>
                <Text style={s.muted}>Change to give</Text>
                <Text style={{ fontSize: 32, fontWeight: "800", color: colors.success }}>{m(change)}</Text>
              </View>
            ) : null}
            {qr || terminal ? (
              <Button
                big
                title={`${qr ? "UPI QR" : "Card terminal"} ${valid ? m(amount) : ""}`}
                disabled={!valid || tooMuch || balance <= 0 || busy}
                onPress={() => setTaking(qr ? "upi" : "card")}
              />
            ) : null}
            <Button
              big={!(qr || terminal)}
              variant={qr || terminal ? "secondary" : "primary"}
              loading={busy}
              disabled={!valid || tooMuch || balance <= 0 || !tipValid}
              title={valid && amount < balance ? `Take ${methodLabel[method]} ${m(amount)} (split)` : `Take ${methodLabel[method]} ${valid ? m(amount) : ""}`}
              onPress={() =>
                onPay({
                  method,
                  amount,
                  ...(tip > 0 ? { tip } : {}),
                  ...(method === "voucher" ? { voucherCode: voucherCode.trim() } : {}),
                  ...(reference.trim() && method !== "cash" && method !== "voucher" && method !== "points" ? { reference: reference.trim() } : {}),
                })
              }
            />
          </ScrollView>
        </KeyboardAvoidingView>
        {/* Inside this modal so it shows above it. */}
        <TakePayment
          visible={!!taking}
          method={taking ?? "upi"}
          amount={valid ? amount : 0}
          refModule="restaurant"
          refId={order.id}
          refNo={order.invoiceNo}
          onPaid={(i) => {
            setTaking(null);
            onPay({ method: i.method, amount: i.amount, intentId: i.id });
          }}
          onClose={() => setTaking(null)}
        />
      </SafeAreaView>
    </Modal>
  );
}

/** Split a running order into checks: equally into N, or by seat (the lines' seat numbers). */
export function SplitDialog({
  visible,
  busy,
  onSplit,
  onClose,
}: {
  visible: boolean;
  busy: boolean;
  onSplit: (s: SplitInput) => void;
  onClose: () => void;
}) {
  return (
    <Dialog visible={visible} onClose={onClose}>
      <H2>Split the bill</H2>
      <Muted>Each check becomes its own order and invoice.</Muted>
      <Text style={s.label}>Equally into</Text>
      <View style={s.chips}>
        {[2, 3, 4, 5, 6].map((n) => (
          <Button key={n} title={String(n)} variant="secondary" disabled={busy} onPress={() => onSplit({ mode: "equal", parts: n })} style={{ minWidth: 56 }} />
        ))}
      </View>
      <Button title="By seat" variant="secondary" loading={busy} onPress={() => onSplit({ mode: "seat" })} />
      <Button title="Cancel" variant="ghost" onPress={onClose} />
    </Dialog>
  );
}

/** Pick another running order to merge into this one. */
export function OrderPicker({
  visible,
  orders,
  currency,
  title,
  onPick,
  onClose,
}: {
  visible: boolean;
  orders: RestaurantOrder[];
  currency: string;
  title: string;
  onPick: (o: RestaurantOrder) => void;
  onClose: () => void;
}) {
  return (
    <Dialog visible={visible} onClose={onClose}>
      <H2>{title}</H2>
      <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ gap: space.sm }}>
        {orders.length === 0 ? <Muted>No other open orders.</Muted> : null}
        {orders.map((o) => (
          <Pressable key={o.id} onPress={() => onPick(o)} style={({ pressed }) => [st.tableChip, pressed && { backgroundColor: colors.chip }]}>
            <Row style={{ justifyContent: "space-between" }}>
              <Text style={[s.body, { fontWeight: "700", flex: 1 }]} numberOfLines={1}>
                {orderTitle(o)}
              </Text>
              <Text style={s.body}>{formatMoney(o.total, currency)}</Text>
            </Row>
            <Muted>#{o.number}</Muted>
          </Pressable>
        ))}
      </ScrollView>
      <Button title="Cancel" variant="ghost" onPress={onClose} />
    </Dialog>
  );
}

/** "3 actions waiting to sync" (offline queue), with retry / discard for ones the server refused. */
export function OutboxNotice({ storeId }: { storeId: string }) {
  const entries = useRestaurantOutbox(storeId);
  if (!entries.length) return null;
  const failed = entries.filter((e) => e.error);
  return (
    <View style={st.notice}>
      <Text style={{ color: colors.warning, fontWeight: "600" }}>
        {entries.length} action{entries.length === 1 ? "" : "s"} waiting to sync
      </Text>
      {failed.map((e) => (
        <View key={e.id} style={{ gap: 2 }}>
          <Text style={{ color: colors.danger }}>
            {e.action.kind === "createOrder" ? "Open order" : e.action.kind === "addLines" ? "Add items" : "Send to kitchen"}: {e.error}
          </Text>
          <Row>
            <Button title="Discard" variant="ghost" onPress={() => discard(e.id)} />
          </Row>
        </View>
      ))}
      <Row>
        <Button title={failed.length ? "Retry all" : "Sync now"} variant="secondary" onPress={() => (failed.length ? retryFailed() : flushRestaurantOutbox())} />
      </Row>
    </View>
  );
}

const st = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.4)", justifyContent: "center", padding: space.lg },
  box: { backgroundColor: colors.card, borderRadius: radius, padding: space.xl, gap: space.md, width: "100%", maxWidth: 460, alignSelf: "center" },
  cover: {
    width: 64,
    height: 64,
    borderRadius: radius,
    borderWidth: 1.5,
    borderColor: colors.border,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.card,
  },
  tableChip: { padding: space.md, borderRadius: radius, borderWidth: 1, borderColor: colors.border, minWidth: 110 },
  notice: { backgroundColor: colors.warningBg, borderRadius: radius, padding: space.md, gap: space.xs },
});
