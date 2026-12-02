import { useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { CatalogItem, GRNInput, PurchaseOrder, Supplier, Unit } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatMoney, formatQty, parseMoney, parseQty, roundQty, toMoneyInput } from "../../../format";
import { showError } from "../../../errors";
import { Scanner } from "../../../Scanner";
import { loadCachedCatalog, searchCatalog } from "../catalogCache";
import { isParent, lookupCode, useRetailSettings, type Found } from "../lookup";
import { SupplierPicker, VariantPicker } from "../pickers";
import { Button, Card, Chips, Field, H2, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

interface Line {
  productId: string;
  name: string;
  unit: Unit;
  trackBatches: boolean;
  quantity: string;
  free: string;
  cost: string;
  batchNo: string;
  expiresOn: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Goods received (GRN) with the supplier's bill, against an open purchase order or on its own. */
export function ReceiveGoodsScreen() {
  const { store, currency } = useStore();
  const settings = useRetailSettings(store.businessId);
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [supplier, setSupplier] = useState<Supplier | null>(null);
  const [orders, setOrders] = useState<PurchaseOrder[]>([]);
  const [poId, setPoId] = useState("none");
  const [lines, setLines] = useState<Line[]>([]);
  const [billNo, setBillNo] = useState("");
  const [billDate, setBillDate] = useState("");
  const [charges, setCharges] = useState("");
  const [search, setSearch] = useState("");
  const [picking, setPicking] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [variantParent, setVariantParent] = useState<CatalogItem | null>(null);
  const [busy, setBusy] = useState(false);
  const m = (n: number) => formatMoney(n, currency);

  useEffect(() => {
    loadCachedCatalog(store.id).then((c) => setCatalog(c?.items ?? []));
  }, [store.id]);

  useEffect(() => {
    setOrders([]);
    setPoId("none");
    if (!supplier) return;
    api.retail.purchaseOrders(store.id, "open").then(
      (os) => setOrders(os.filter((o) => o.supplierId === supplier.id)),
      () => {},
    );
  }, [supplier, store.id]);

  const choosePo = (id: string) => {
    setPoId(id);
    const po = orders.find((o) => o.id === id);
    if (!po) return;
    const byId = new Map(catalog.map((i) => [i.id, i]));
    setLines(
      po.lines
        .filter((l) => l.quantity - l.received > 0)
        .map((l) => ({
          productId: l.productId,
          name: l.name,
          unit: l.unit,
          trackBatches: byId.get(l.productId)?.trackBatches ?? false,
          quantity: String(roundQty(l.quantity - l.received)),
          free: "",
          cost: toMoneyInput(l.cost, currency),
          batchNo: "",
          expiresOn: "",
        })),
    );
  };

  const addItem = (item: CatalogItem, qty = 1) =>
    setLines((ls) => {
      const i = ls.findIndex((l) => l.productId === item.id);
      if (i >= 0) return ls.map((l, j) => (j === i ? { ...l, quantity: String(roundQty((parseQty(l.quantity) || 0) + qty)) } : l));
      return [
        ...ls,
        {
          productId: item.id,
          name: item.name,
          unit: item.unit,
          trackBatches: item.trackBatches,
          quantity: String(qty),
          free: "",
          cost: toMoneyInput(item.cost, currency),
          batchNo: "",
          expiresOn: "",
        },
      ];
    });

  const addFound = (f: Found) => {
    if (f.kind === "pack") addItem(f.item, f.pack.packSize);
    else if (f.kind === "scale") addItem(f.item, f.quantity ?? 1);
    else if (isParent(f.item)) {
      setScanning(false);
      setVariantParent(f.item);
    } else addItem(f.item);
  };

  const onScan = async (code: string) => {
    const f = await lookupCode(store.id, catalog, code, settings?.scale ?? null);
    if (f) addFound(f);
    else Alert.alert("Not found", `No product matches ${code}.`);
  };

  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const parsed = lines.map((l) => ({
    l,
    quantity: parseQty(l.quantity),
    free: l.free.trim() ? parseQty(l.free) : 0,
    cost: parseMoney(l.cost || "0", currency),
  }));
  const chargesMinor = charges.trim() ? parseMoney(charges, currency) : 0;
  const lineErrors = parsed.some(
    (x) =>
      !Number.isFinite(x.quantity) ||
      x.quantity < 0 ||
      !Number.isFinite(x.free) ||
      x.free < 0 ||
      x.quantity + x.free <= 0 ||
      !Number.isFinite(x.cost) ||
      x.cost < 0 ||
      (x.l.expiresOn.trim() && !DATE.test(x.l.expiresOn.trim())),
  );
  const badDate = !!billDate.trim() && !DATE.test(billDate.trim());
  const subtotal = parsed.reduce((a, x) => a + (Number.isFinite(x.cost * x.quantity) ? Math.round(x.cost * x.quantity) : 0), 0);
  const valid = !!supplier && lines.length > 0 && !lineErrors && !badDate && Number.isFinite(chargesMinor) && chargesMinor >= 0;

  const submit = async () => {
    if (!supplier) return;
    const input: GRNInput = {
      supplierId: supplier.id,
      ...(poId !== "none" ? { poId } : {}),
      billNo: billNo.trim() || undefined,
      billDate: billDate.trim() || null,
      charges: chargesMinor || undefined,
      lines: parsed.map((x) => ({
        productId: x.l.productId,
        quantity: x.quantity,
        ...(x.free ? { free: x.free } : {}),
        cost: x.cost,
        ...(x.l.trackBatches || x.l.batchNo.trim() ? { batchNo: x.l.batchNo.trim(), expiresOn: x.l.expiresOn.trim() || null } : {}),
      })),
    };
    setBusy(true);
    try {
      const grn = await api.retail.receiveGoods(store.id, input);
      Alert.alert("Goods received", `${grn.grnNo}: ${m(grn.total)} posted to ${grn.supplierName}.`);
      setLines([]);
      setBillNo("");
      setBillDate("");
      setCharges("");
      setSupplier(null);
    } catch (e) {
      showError(e, "Could not receive goods");
    } finally {
      setBusy(false);
    }
  };

  const results = search.trim() ? searchCatalog(catalog, search, 8) : [];
  const poOptions = ["none", ...orders.map((o) => o.id)];
  const poLabels = Object.fromEntries([["none", "No order"], ...orders.map((o) => [o.id, o.poNo])]);

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
      <ScrollView style={s.screen} contentContainerStyle={[s.content, { maxWidth: 720, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
        <Text style={s.label}>Supplier</Text>
        <Button title={supplier ? supplier.name : "Choose supplier"} variant="secondary" onPress={() => setPicking(true)} />
        {supplier && orders.length ? (
          <>
            <Text style={s.label}>Against purchase order</Text>
            <Chips options={poOptions} value={poId} onChange={choosePo} labels={poLabels} />
          </>
        ) : null}
        <Row style={{ alignItems: "flex-start" }}>
          <View style={{ flex: 1 }}>
            <Field label="Bill no." value={billNo} onChangeText={setBillNo} autoCapitalize="characters" />
          </View>
          <View style={{ flex: 1 }}>
            <Field label="Bill date" value={billDate} onChangeText={setBillDate} placeholder="YYYY-MM-DD" />
          </View>
          <View style={{ flex: 1 }}>
            <Field label={`Charges (${currency})`} hint="Freight etc." value={charges} onChangeText={setCharges} keyboardType="decimal-pad" />
          </View>
        </Row>
        {badDate ? <Text style={{ color: colors.danger }}>Bill date as YYYY-MM-DD.</Text> : null}

        <H2>Items</H2>
        <Row>
          <TextInput
            value={search}
            onChangeText={setSearch}
            onSubmitEditing={() => {
              if (/^\d{6,}$/.test(search.trim())) onScan(search.trim()).then(() => setSearch(""));
            }}
            placeholder="Search or type a barcode"
            placeholderTextColor={colors.muted}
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
            <Text style={s.body}>{i.name}</Text>
            <Muted>
              {i.barcode || i.sku} · stock {formatQty(i.stock, i.unit)}
            </Muted>
          </Pressable>
        ))}
        {lines.map((l, i) => (
          <Card key={l.productId} style={{ gap: space.xs }}>
            <Row style={{ justifyContent: "space-between" }}>
              <Text style={[s.body, { flex: 1, fontWeight: "600" }]}>{l.name}</Text>
              <Button title="✕" variant="ghost" onPress={() => setLines((ls) => ls.filter((_, j) => j !== i))} />
            </Row>
            <Row style={{ alignItems: "flex-start" }}>
              <View style={{ flex: 1 }}>
                <Field label={`Qty (${l.unit})`} value={l.quantity} onChangeText={(t) => setLine(i, { quantity: t })} keyboardType="decimal-pad" />
              </View>
              <View style={{ flex: 1 }}>
                <Field label="Free" value={l.free} onChangeText={(t) => setLine(i, { free: t })} keyboardType="decimal-pad" placeholder="0" />
              </View>
              <View style={{ flex: 1 }}>
                <Field label="Cost / unit" hint="Before tax" value={l.cost} onChangeText={(t) => setLine(i, { cost: t })} keyboardType="decimal-pad" />
              </View>
            </Row>
            {l.trackBatches ? (
              <Row style={{ alignItems: "flex-start" }}>
                <View style={{ flex: 1 }}>
                  <Field label="Batch no." value={l.batchNo} onChangeText={(t) => setLine(i, { batchNo: t })} autoCapitalize="characters" />
                </View>
                <View style={{ flex: 1 }}>
                  <Field label="Expires on" value={l.expiresOn} onChangeText={(t) => setLine(i, { expiresOn: t })} placeholder="YYYY-MM-DD" />
                </View>
              </Row>
            ) : null}
          </Card>
        ))}
        {lineErrors ? <Text style={{ color: colors.danger }}>Check the quantities, costs and expiry dates (YYYY-MM-DD).</Text> : null}
        {lines.length ? <Muted>About {m(subtotal + (Number.isFinite(chargesMinor) ? chargesMinor : 0))} before tax (the server adds the tax).</Muted> : null}
        <Button title="Receive goods" big loading={busy} disabled={!valid} onPress={submit} />
      </ScrollView>
      <SupplierPicker
        visible={picking}
        onClose={() => setPicking(false)}
        onPick={(sp) => {
          setSupplier(sp);
          setPicking(false);
        }}
      />
      <Scanner visible={scanning} continuous onClose={() => setScanning(false)} onScan={onScan} title="Scan goods received" />
      <VariantPicker
        parent={variantParent}
        catalog={catalog}
        onClose={() => setVariantParent(null)}
        onPick={(v) => {
          setVariantParent(null);
          addItem(v);
        }}
      />
    </KeyboardAvoidingView>
  );
}
