// Small building blocks of the restaurant screens: veg/non-veg mark, covers picker, dish sheet (qty + note),
// table picker, delivery details and the payment sheet.
import { useEffect, useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { FloorTable, FoodType, MenuItem, PaymentMethod, RestaurantOrder } from "@pos/api-client";
import { formatMoney, parseMoney, toMoneyInput } from "../../format";
import { Button, Chips, Field, H2, Muted, Row, s } from "../../ui";
import { colors, radius, space } from "../../theme";
import { foodColor, methodLabel } from "./util";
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

/** Long-press on a dish: quantity and a note for the kitchen. */
export function ItemSheet({
  item,
  currency,
  onAdd,
  onClose,
}: {
  item: MenuItem | null;
  currency: string;
  onAdd: (quantity: number, note: string) => void;
  onClose: () => void;
}) {
  const [qty, setQty] = useState(1);
  const [note, setNote] = useState("");
  useEffect(() => {
    if (item) {
      setQty(1);
      setNote("");
    }
  }, [item]);
  const left = item?.outlet?.portionsLeft;
  const tooMany = left != null && qty > left;
  return (
    <Dialog visible={!!item} onClose={onClose}>
      {item ? (
        <>
          <Row>
            <FoodDot type={item.foodType} />
            <Text style={[s.h2, { flex: 1 }]}>{item.name}</Text>
            <Text style={s.body}>{formatMoney(outletPrice(item), currency)}</Text>
          </Row>
          {item.description ? <Muted>{item.description}</Muted> : null}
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
          <Row style={{ justifyContent: "flex-end" }}>
            <Button title="Cancel" variant="ghost" onPress={onClose} />
            <Button title={`Add ${qty}`} onPress={() => onAdd(qty, note.trim())} style={{ minWidth: 120 }} />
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
 * order closes once paid in full. Only cash may be more than the balance (the server gives the change).
 */
export function PaySheet({
  order,
  visible,
  currency,
  busy,
  onPay,
  onClose,
}: {
  order: RestaurantOrder;
  visible: boolean;
  currency: string;
  busy: boolean;
  onPay: (p: { method: PaymentMethod; amount: number; reference?: string }) => void;
  onClose: () => void;
}) {
  const m = (n: number) => formatMoney(n, currency);
  const balance = Math.max(0, order.balance);
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [amountText, setAmountText] = useState("");
  const [reference, setReference] = useState("");
  useEffect(() => {
    if (visible) {
      setAmountText(toMoneyInput(balance, currency));
      setReference("");
    }
  }, [visible, balance, currency]);
  const amount = parseMoney(amountText, currency);
  const valid = Number.isFinite(amount) && amount > 0;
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
            <Chips options={METHODS} value={method} onChange={setMethod} labels={{ upi: "UPI" }} />
            <Text style={s.label}>{method === "cash" ? "Cash tendered" : "Amount"}</Text>
            <TextInput
              value={amountText}
              onChangeText={setAmountText}
              keyboardType="decimal-pad"
              selectTextOnFocus
              style={[s.input, { fontSize: 28, minHeight: 64, textAlign: "center" }]}
            />
            {tooMuch ? <Text style={{ color: colors.danger }}>Only cash can be more than the balance.</Text> : null}
            {method === "cash" && balance > 0 ? (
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
            {change > 0 ? (
              <View style={{ alignItems: "center", padding: space.md, backgroundColor: colors.successBg, borderRadius: radius }}>
                <Text style={s.muted}>Change to give</Text>
                <Text style={{ fontSize: 32, fontWeight: "800", color: colors.success }}>{m(change)}</Text>
              </View>
            ) : null}
            <Button
              big
              loading={busy}
              disabled={!valid || tooMuch || balance <= 0}
              title={valid && amount < balance ? `Take ${methodLabel[method]} ${m(amount)} (split)` : `Take ${methodLabel[method]} ${valid ? m(amount) : ""}`}
              onPress={() => onPay({ method, amount, ...(reference.trim() && method !== "cash" ? { reference: reference.trim() } : {}) })}
            />
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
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
});
