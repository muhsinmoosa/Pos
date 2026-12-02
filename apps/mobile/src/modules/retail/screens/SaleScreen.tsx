import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Modal, Pressable, ScrollView, Share, Text, TextInput, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import * as Crypto from "expo-crypto";
import type { CatalogItem, PaymentInput, PaymentMethod, Refund, RefundInput, Sale, SaleLine } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { hasRole } from "../../../roles";
import { isApprovalCancelled, useApproval } from "../../../approval";
import { creditNoteFromRefund, paymentLabel, paymentText, receiptFromSale, setCurrentReceipt, shareReceiptPdf, shareReceiptText } from "../receipt";
import { ReceiptView } from "../ReceiptView";
import { PaySheet } from "../PaySheet";
import { SendBillButton } from "../SendBill";
import { useGrowthSettings } from "../growth";
import { QrView } from "../../../QrView";
import { loadCachedCatalog, searchCatalog } from "../catalogCache";
import { addItem, addScaleLabel, cartTotals, lineEstimate, setQty, toSaleLines, type CartLine } from "../cart";
import { attributesText, isParent, lookupCode, useRetailSettings, type Found } from "../lookup";
import { VariantPicker } from "../pickers";
import { formatDateTime, formatMoney, formatQty, isWeighed, parseQty, roundQty } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Scanner } from "../../../Scanner";
import { Button, Card, Chips, Field, H2, Loading, Muted, Row, SwitchRow, s } from "../../../ui";
import { colors, space } from "../../../theme";

const METHODS: PaymentMethod[] = ["cash", "card", "upi", "other"];

/** How a refund is given back: a payment method, or store credit (a new voucher code). */
type RefundChoice = PaymentMethod | "store_credit";
const refundLabels: Partial<Record<RefundChoice, string>> = {
  upi: "UPI",
  account: "Off their account",
  points: "Back to points",
  voucher: "Back to the voucher",
  store_credit: "Store credit",
};

/**
 * Money back for a sale: cash/card/UPI/other; "account" when it had a customer (takes it off what they owe); points
 * and the voucher only when it was paid that way (they go back where they came from); or store credit.
 */
function refundMethods(sale: Sale): RefundChoice[] {
  const paidBy = (m: PaymentMethod) => sale.payments.some((p) => p.method === m);
  return [
    ...METHODS,
    ...(sale.customerId ? (["account"] as const) : []),
    ...(sale.customerId && paidBy("points") ? (["points"] as const) : []),
    ...(paidBy("voucher") ? (["voucher"] as const) : []),
    "store_credit",
  ];
}
function defaultRefundMethod(sale: Sale): RefundChoice {
  const m = sale.payments.find((p) => p.method !== "exchange")?.method;
  return m && m !== "exchange" && refundMethods(sale).includes(m) ? m : "cash";
}
/** The refund input's method and store credit fields for a choice. */
function refundFields(c: RefundChoice, days: string): Pick<RefundInput, "method" | "storeCredit" | "storeCreditDays"> {
  if (c !== "store_credit") return { method: c };
  const d = Math.round(Number(days));
  return { method: "voucher", storeCredit: true, storeCreditDays: Number.isFinite(d) && d > 0 ? Math.min(d, 3650) : 0 };
}

function StoreCreditFields({ choice, days, setDays }: { choice: RefundChoice; days: string; setDays: (d: string) => void }) {
  if (choice !== "store_credit") return null;
  return (
    <Field
      label="Store credit valid for (days)"
      value={days}
      onChangeText={setDays}
      keyboardType="number-pad"
      hint="0 or empty = no expiry. The customer gets a code to spend at the till."
    />
  );
}

/** Estimate of what returning q of a line gives back: its share of the line total (the server computes it). */
const returnEstimate = (l: SaleLine, q: number) => Math.round((l.total * q) / l.quantity);

export function SaleScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { store, business, currency, roles } = useStore();
  // Managers refund directly (can_refund); anyone else needs a manager's PIN (the approval helper asks).
  const isManager = hasRole(roles, "manager");
  const [sale, setSale] = useState<Sale | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<"refund" | "exchange" | null>(null);
  // A voucher / store credit code given back by a refund, shown to hand to the customer.
  const [code, setCode] = useState<{ code: string; amount: number; creditNoteNo: string } | null>(null);
  const m = (n: number) => formatMoney(n, currency);

  const load = useCallback(() => {
    api.retail.sale(store.id, id).then(setSale, (e) => setError(errorMessage(e)));
  }, [store.id, id]);
  useEffect(load, [load]);

  if (error) return <Muted>{error}</Muted>;
  if (!sale) return <Loading />;
  const refundable = sale.lines.some((l) => l.quantity - l.refundedQuantity > 0);
  const r = receiptFromSale(sale, store, business);
  const shareNote = (rf: Refund, pdf: boolean) => {
    const doc = creditNoteFromRefund(sale, rf, store, business);
    (pdf ? shareReceiptPdf(doc, business) : shareReceiptText(doc, business)).catch((e) => showError(e));
  };

  return (
    <ScrollView style={s.screen} contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]}>
      <ReceiptView r={r} business={business} />
      {sale.exchangeOf ? <Muted>Exchange: items came back from another sale.</Muted> : null}
      {sale.refunds.length ? (
        <Card style={{ gap: space.sm }}>
          <H2>Credit notes</H2>
          {sale.refunds.map((rf) => (
            <View key={rf.id} style={{ gap: 4, paddingVertical: 4 }}>
              <Row style={{ justifyContent: "space-between" }}>
                <Text style={[s.body, { fontWeight: "600" }]}>{rf.creditNoteNo}</Text>
                <Text style={s.body}>−{m(rf.amount)}</Text>
              </Row>
              <Muted>
                {formatDateTime(rf.createdAt)} · {paymentText({ method: rf.method, amount: rf.amount, voucherCode: rf.voucherCode })}
                {rf.credited ? ` · ${m(rf.credited)} toward an exchange` : ""}
                {rf.reason ? ` · ${rf.reason}` : ""}
                {rf.approvedBy ? " · approved by a manager" : ""}
              </Muted>
              <Row style={{ gap: space.md }}>
                <Pressable onPress={() => shareNote(rf, true)} hitSlop={6}>
                  <Text style={{ color: colors.primary, fontWeight: "600" }}>Share PDF</Text>
                </Pressable>
                <Pressable onPress={() => shareNote(rf, false)} hitSlop={6}>
                  <Text style={{ color: colors.primary, fontWeight: "600" }}>Share text</Text>
                </Pressable>
                {rf.voucherCode ? (
                  <Pressable onPress={() => setCode({ code: rf.voucherCode, amount: rf.amount - rf.credited, creditNoteNo: rf.creditNoteNo })} hitSlop={6}>
                    <Text style={{ color: colors.primary, fontWeight: "600" }}>Show code</Text>
                  </Pressable>
                ) : null}
              </Row>
            </View>
          ))}
        </Card>
      ) : null}
      <Row style={{ gap: space.sm }}>
        <Button title="Share PDF" variant="secondary" style={{ flex: 1 }} onPress={() => shareReceiptPdf(r, business).catch((e) => showError(e))} />
        <Button title="Share text" variant="secondary" style={{ flex: 1 }} onPress={() => shareReceiptText(r, business).catch((e) => showError(e))} />
      </Row>
      <SendBillButton refId={sale.id} refNo={sale.receiptNo} total={sale.total} customerId={sale.customerId} customerPhone={sale.customerPhone} />
      {refundable ? (
        <>
          <Row style={{ gap: space.sm }}>
            <Button title="Refund…" variant="danger" big style={{ flex: 1 }} onPress={() => setSheet("refund")} />
            <Button title="Exchange…" variant="secondary" big style={{ flex: 1 }} onPress={() => setSheet("exchange")} />
          </Row>
          {!isManager ? <Muted>Refunds and exchanges need a manager's PIN.</Muted> : null}
        </>
      ) : null}
      <RefundSheet
        visible={sheet === "refund"}
        sale={sale}
        currency={currency}
        onClose={() => setSheet(null)}
        onDone={(rf) => {
          setSheet(null);
          load();
          if (rf.voucherCode) setCode({ code: rf.voucherCode, amount: rf.amount - rf.credited, creditNoteNo: rf.creditNoteNo });
        }}
      />
      <VoucherCodeSheet shown={code} currency={currency} onClose={() => setCode(null)} />
      <ExchangeSheet
        visible={sheet === "exchange"}
        sale={sale}
        onClose={() => setSheet(null)}
        onDone={() => {
          setSheet(null);
          load();
        }}
      />
    </ScrollView>
  );
}

/** Return quantities per line of a sale (shared by refunds and exchanges). */
function useReturnLines(sale: Sale, visible: boolean) {
  const [qty, setQty] = useState<Record<string, string>>({});
  useEffect(() => {
    if (visible) setQty({});
  }, [visible]);
  const lines = sale.lines
    .map((l) => ({ l, left: roundQty(l.quantity - l.refundedQuantity), q: parseQty(qty[l.id] ?? "0") }))
    .filter((x) => x.left > 0);
  const chosen = lines.filter((x) => Number.isFinite(x.q) && x.q > 0);
  const invalid = lines.some((x) => !Number.isFinite(x.q) || x.q < 0 || x.q > x.left);
  const estimate = chosen.reduce((a, x) => a + returnEstimate(x.l, x.q), 0);
  return { qty, setQty, lines, chosen, invalid, estimate };
}

function ReturnLines({ sale, rl, currency }: { sale: Sale; rl: ReturnType<typeof useReturnLines>; currency: string }) {
  const m = (n: number) => formatMoney(n, currency);
  return (
    <>
      {rl.lines.map(({ l, left, q }) => (
        <Card key={l.id} style={{ gap: space.sm }}>
          <Row style={{ justifyContent: "space-between" }}>
            <Text style={[s.body, { flex: 1 }]}>
              {l.name}
              {Object.keys(l.attributes ?? {}).length ? ` (${attributesText(l.attributes)})` : ""}
            </Text>
            <Button title="All" variant="ghost" onPress={() => rl.setQty({ ...rl.qty, [l.id]: String(left) })} />
          </Row>
          <Muted>
            Sold {formatQty(l.quantity, l.unit)} · returnable {formatQty(left, l.unit)} · line total {m(l.total)}
          </Muted>
          <Field
            label={`Quantity back${isWeighed(l.unit) ? ` (${l.unit})` : ""}`}
            value={rl.qty[l.id] ?? ""}
            onChangeText={(t) => rl.setQty({ ...rl.qty, [l.id]: t })}
            keyboardType="decimal-pad"
            placeholder="0"
          />
          {Number.isFinite(q) && q > left ? <Text style={{ color: colors.danger }}>At most {formatQty(left, l.unit)}</Text> : null}
        </Card>
      ))}
      {!rl.lines.length ? <Muted>Everything on {sale.receiptNo} has come back already.</Muted> : null}
    </>
  );
}

function RefundSheet({
  visible,
  sale,
  currency,
  onClose,
  onDone,
}: {
  visible: boolean;
  sale: Sale;
  currency: string;
  onClose: () => void;
  onDone: (refund: Refund) => void;
}) {
  const { store } = useStore();
  const approve = useApproval();
  const rl = useReturnLines(sale, visible);
  const [method, setMethod] = useState<RefundChoice>(defaultRefundMethod(sale));
  const [creditDays, setCreditDays] = useState("365");
  const [reason, setReason] = useState("");
  const [restock, setRestock] = useState(true);
  const [busy, setBusy] = useState(false);
  // One id per open sheet, so a retried tap can't refund twice.
  const [refundId, setRefundId] = useState(() => Crypto.randomUUID());
  const m = (n: number) => formatMoney(n, currency);

  useEffect(() => {
    if (visible) {
      setReason("");
      setRestock(true);
      setMethod(defaultRefundMethod(sale));
      setCreditDays("365");
      setRefundId(Crypto.randomUUID());
    }
  }, [visible, sale]);

  const submit = async () => {
    setBusy(true);
    try {
      const input: RefundInput = {
        id: refundId,
        lines: rl.chosen.map((x) => ({ lineId: x.l.id, quantity: x.q })),
        ...refundFields(method, creditDays),
        reason: reason.trim() || undefined,
        restock,
      };
      const refund = await approve(
        (pin) => api.retail.refund(store.id, sale.id, pin ? { ...input, approvalPin: pin } : input),
        `Refund ${sale.receiptNo}`,
      );
      onDone(refund);
      if (!refund.voucherCode) Alert.alert("Refunded", `Credit note ${refund.creditNoteNo}: ${m(refund.amount)} by ${paymentLabel(refund.method)}.`);
    } catch (e) {
      if (!isApprovalCancelled(e)) showError(e, "Refund failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>Refund {sale.receiptNo}</H2>
          <Button title="Cancel" variant="ghost" onPress={onClose} />
        </View>
        <ScrollView contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
          <ReturnLines sale={sale} rl={rl} currency={currency} />
          <Text style={s.label}>Refund method</Text>
          <Chips options={refundMethods(sale)} value={method} onChange={setMethod} labels={refundLabels} />
          <StoreCreditFields choice={method} days={creditDays} setDays={setCreditDays} />
          <Field label="Reason" value={reason} onChangeText={setReason} placeholder="Damaged, wrong item…" />
          <SwitchRow label="Put items back in stock" value={restock} onChange={setRestock} />
          <Button
            title={rl.chosen.length ? `Refund about ${m(rl.estimate)}` : "Choose items to refund"}
            variant="danger"
            big
            disabled={!rl.chosen.length || rl.invalid}
            loading={busy}
            onPress={submit}
          />
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

/** Return items and sell new ones in one go: the return pays for the new items; the difference is paid or given back. */
function ExchangeSheet({ visible, sale, onClose, onDone }: { visible: boolean; sale: Sale; onClose: () => void; onDone: () => void }) {
  const { store, business, currency, pricesIncludeTax } = useStore();
  const settings = useRetailSettings(store.businessId);
  const growth = useGrowthSettings(store.businessId);
  const approve = useApproval();
  const rl = useReturnLines(sale, visible);
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [search, setSearch] = useState("");
  const [scanning, setScanning] = useState(false);
  const [variantParent, setVariantParent] = useState<CatalogItem | null>(null);
  const [method, setMethod] = useState<RefundChoice>(defaultRefundMethod(sale));
  const [creditDays, setCreditDays] = useState("365");
  const [paying, setPaying] = useState(false);
  const [reason, setReason] = useState("");
  const [quoteTotal, setQuoteTotal] = useState<{ key: string; total: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [ids, setIds] = useState(() => ({ refund: Crypto.randomUUID(), sale: Crypto.randomUUID() }));
  const m = (n: number) => formatMoney(n, currency);

  useEffect(() => {
    if (!visible) return;
    setCart([]);
    setSearch("");
    setReason("");
    setMethod(defaultRefundMethod(sale));
    setCreditDays("365");
    setPaying(false);
    setIds({ refund: Crypto.randomUUID(), sale: Crypto.randomUUID() });
    loadCachedCatalog(store.id).then((c) => setCatalog(c?.items ?? []));
  }, [visible, store.id, sale]);

  const newLines = useMemo(() => toSaleLines(cart), [cart]);
  const key = JSON.stringify(newLines);
  useEffect(() => {
    if (!cart.length) return;
    let live = true;
    const t = setTimeout(() => {
      api.retail
        .quote(store.id, { lines: newLines, ...(sale.customerId ? { customerId: sale.customerId } : {}) })
        .then((q) => live && setQuoteTotal({ key, total: q.total }), () => live && setQuoteTotal(null));
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [store.id, newLines, key, cart.length, sale.customerId]);

  const newTotal = cart.length ? (quoteTotal?.key === key ? quoteTotal.total : cartTotals(cart, pricesIncludeTax, null, business?.roundTo ?? 0).total) : 0;
  const net = newTotal - rl.estimate;

  const addFound = (f: Found) => {
    if (f.kind === "pack") setCart((c) => addItem(c, f.item, 1, f.pack));
    else if (f.kind === "scale") setCart((c) => addScaleLabel(c, f.item, f.code, f.quantity, f.price));
    else if (isParent(f.item)) {
      setScanning(false);
      setVariantParent(f.item);
    } else setCart((c) => addItem(c, f.item, 1));
  };
  const onScan = async (code: string) => {
    const f = await lookupCode(store.id, catalog, code, settings?.scale ?? null);
    if (f) addFound(f);
    else Alert.alert("Not found", `No active product matches ${code}.`);
  };
  const results = search.trim() ? searchCatalog(catalog, search, 8) : [];

  // payments: what the customer pays (from the pay sheet) when the new items cost more; none otherwise.
  const submit = async (payments: PaymentInput[]) => {
    setBusy(true);
    try {
      const ret: RefundInput = {
        id: ids.refund,
        lines: rl.chosen.map((x) => ({ lineId: x.l.id, quantity: x.q })),
        // How any difference owed to the customer goes back (also used if the server's difference turns out negative).
        ...refundFields(method, creditDays),
        reason: reason.trim() || "Exchange",
      };
      const newSale = {
        id: ids.sale,
        lines: newLines,
        payments,
        ...(sale.customerId ? { customerId: sale.customerId } : {}),
      };
      const res = await approve(
        (pin) => api.retail.exchange(store.id, { saleId: sale.id, return: ret, sale: newSale, ...(pin ? { approvalPin: pin } : {}) }),
        `Exchange on ${sale.receiptNo}`,
      );
      setPaying(false);
      onDone();
      setCurrentReceipt(receiptFromSale(res.sale, store, business));
      router.push("/receipt");
      Alert.alert(
        "Exchange done",
        res.net > 0
          ? `The customer paid ${m(res.net)} more.`
          : res.net < 0
            ? res.refund.voucherCode
              ? `${m(-res.net)} on ${res.refund.voucherCode} (${paymentLabel(res.refund.method)}): give the customer this code. Credit note ${res.refund.creditNoteNo}.`
              : `Give back ${m(-res.net)} (${paymentLabel(res.refund.method)}). Credit note ${res.refund.creditNoteNo}.`
            : `Even swap. Credit note ${res.refund.creditNoteNo}.`,
      );
    } catch (e) {
      if (!isApprovalCancelled(e)) showError(e, "Exchange failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>Exchange {sale.receiptNo}</H2>
          <Button title="Cancel" variant="ghost" onPress={onClose} />
        </View>
        <ScrollView contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
          <H2>1. Items coming back</H2>
          <ReturnLines sale={sale} rl={rl} currency={currency} />
          <H2>2. New items</H2>
          <Row>
            <TextInput
              value={search}
              onChangeText={setSearch}
              placeholder="Search or type a barcode"
              placeholderTextColor={colors.muted}
              onSubmitEditing={() => {
                if (/^\d{6,}$/.test(search.trim())) onScan(search.trim()).then(() => setSearch(""));
              }}
              style={[s.input, { flex: 1 }]}
            />
            <Button title="Scan" onPress={() => setScanning(true)} />
          </Row>
          {results.map((i) => (
            <Pressable
              key={i.id}
              onPress={() => {
                addFound({ kind: "product", item: i });
                setSearch("");
              }}
              style={{ paddingVertical: space.sm, borderBottomWidth: 1, borderColor: colors.border }}
            >
              <Row style={{ justifyContent: "space-between" }}>
                <Text style={[s.body, { flex: 1 }]}>{i.name}</Text>
                <Text style={s.body}>{m(i.storePrice)}</Text>
              </Row>
            </Pressable>
          ))}
          {cart.map((l) => (
            <Row key={l.key} style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={s.body}>
                  {l.item.name}
                  {l.pack ? ` · ${l.pack.label || `pack of ${l.pack.packSize}`}` : ""}
                </Text>
                <Muted>{m(lineEstimate(l, pricesIncludeTax).total)}</Muted>
              </View>
              {l.scanCode ? (
                <Muted>{formatQty(l.quantity, l.item.unit)}</Muted>
              ) : (
                <Row>
                  <Button title="−" variant="secondary" onPress={() => setCart((c) => setQty(c, l.key, l.quantity - 1))} />
                  <Text style={[s.body, { minWidth: 36, textAlign: "center" }]}>{formatQty(l.quantity)}</Text>
                  <Button title="+" variant="secondary" onPress={() => setCart((c) => setQty(c, l.key, l.quantity + 1))} />
                </Row>
              )}
              {l.scanCode ? <Button title="✕" variant="ghost" onPress={() => setCart((c) => c.filter((x) => x.key !== l.key))} /> : null}
            </Row>
          ))}
          <H2>3. Difference</H2>
          <Card style={{ gap: 4 }}>
            <Row style={{ justifyContent: "space-between" }}>
              <Text style={s.body}>Coming back (about)</Text>
              <Text style={s.body}>−{m(rl.estimate)}</Text>
            </Row>
            <Row style={{ justifyContent: "space-between" }}>
              <Text style={s.body}>New items</Text>
              <Text style={s.body}>{m(newTotal)}</Text>
            </Row>
            <Row style={{ justifyContent: "space-between" }}>
              <Text style={[s.body, { fontWeight: "800" }]}>{net > 0 ? "Customer pays" : net < 0 ? "Give back" : "Even"}</Text>
              <Text style={[s.body, { fontWeight: "800" }]}>{m(Math.abs(net))}</Text>
            </Row>
          </Card>
          {net < 0 ? (
            <>
              <Text style={s.label}>Give back by</Text>
              <Chips options={refundMethods(sale)} value={method} onChange={setMethod} labels={refundLabels} />
              <StoreCreditFields choice={method} days={creditDays} setDays={setCreditDays} />
            </>
          ) : null}
          <Field label="Reason" value={reason} onChangeText={setReason} placeholder="Wrong size…" />
          <Button
            title={net > 0 ? `Take ${m(net)}…` : net < 0 ? `Give back ${m(-net)} and exchange` : "Exchange"}
            big
            disabled={!rl.chosen.length || rl.invalid || busy}
            loading={busy && !paying}
            onPress={() => (net > 0 ? setPaying(true) : void submit([]))}
          />
          <Muted>Amounts are estimates; the server works out the exact difference.</Muted>
        </ScrollView>
      </SafeAreaView>
      <Scanner visible={scanning} continuous onClose={() => setScanning(false)} onScan={onScan} title="Scan new items" />
      <PaySheet
        visible={paying}
        title="Exchange: customer pays"
        total={Math.max(0, net)}
        currency={currency}
        busy={busy}
        customer={sale.customerId ? { id: sale.customerId } : null}
        growth={growth}
        refId={ids.sale}
        onClose={() => setPaying(false)}
        onComplete={(ps) => void submit(ps)}
      />
      <VariantPicker
        parent={variantParent}
        catalog={catalog}
        onClose={() => setVariantParent(null)}
        onPick={(v) => {
          setVariantParent(null);
          setCart((c) => addItem(c, v, 1));
        }}
      />
    </Modal>
  );
}

/** The voucher or store credit code a refund put money on: show it as a QR to photograph, or share it. */
function VoucherCodeSheet({
  shown,
  currency,
  onClose,
}: {
  shown: { code: string; amount: number; creditNoteNo: string } | null;
  currency: string;
  onClose: () => void;
}) {
  const m = (n: number) => formatMoney(n, currency);
  return (
    <Modal visible={!!shown} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={{ flex: 1, padding: space.xl, gap: space.lg, alignItems: "center", backgroundColor: colors.bg }}>
        <Text style={s.h2}>Voucher code</Text>
        {shown ? (
          <>
            <Text style={{ fontSize: 30, fontWeight: "800", color: colors.text }} selectable>
              {shown.code}
            </Text>
            <Muted>
              {m(shown.amount)} from credit note {shown.creditNoteNo} is on this code. The customer pays with it at the till (Voucher).
            </Muted>
            <QrView text={shown.code} size={200} />
            <Row>
              <Button
                title="Share code"
                variant="secondary"
                onPress={() =>
                  void Share.share({ message: `Voucher ${shown.code}: ${m(shown.amount)} credited (credit note ${shown.creditNoteNo}). Show this code at the till.` })
                }
              />
              <Button title="Done" onPress={onClose} />
            </Row>
          </>
        ) : null}
      </View>
    </Modal>
  );
}
