import { useCallback, useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { router, useFocusEffect, useLocalSearchParams, useNavigation } from "expo-router";
import type { Category, Product, ProductInput, TaxRate, Unit } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatMoney, parseMoney, toMoneyInput } from "../../../format";
import { isPlanLimit, planLimitMessage, showError } from "../../../errors";
import { Scanner } from "../../../Scanner";
import { UpgradeNotice, UsageBadge } from "../../../UpgradeNotice";
import { attributesText } from "../lookup";
import { Badge, Button, Card, Chips, Field, H2, Loading, Muted, Row, SwitchRow, s } from "../../../ui";
import { colors, space } from "../../../theme";

const UNITS: Unit[] = ["each", "kg", "g", "l", "ml"];
const CUSTOM = "custom";

/** An extra barcode row as typed (packs: packSize > 1, optional own price). */
interface BarcodeRow {
  barcode: string;
  label: string;
  packSize: string;
  price: string;
}

const splitOptions = (t: string) =>
  t
    .split(",")
    .map((x) => x.trim())
    .filter((x, i, a) => x && a.indexOf(x) === i);

export function ProductEditScreen() {
  // id: edit; parentId (without id): a new variant of that parent.
  const { id, parentId: newVariantOf } = useLocalSearchParams<{ id?: string; parentId?: string }>();
  const navigation = useNavigation();
  const { store, business, currency, refreshMe } = useStore();
  const bid = store.businessId;

  const [loaded, setLoaded] = useState(!id && !newVariantOf);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [sku, setSku] = useState("");
  const [barcode, setBarcode] = useState("");
  const [unit, setUnit] = useState<Unit>("each");
  const [price, setPrice] = useState("");
  const [cost, setCost] = useState("");
  const [mrp, setMrp] = useState("");
  const [tax, setTax] = useState("0");
  const [taxRateId, setTaxRateId] = useState<string>(CUSTOM);
  const [taxRates, setTaxRates] = useState<TaxRate[]>([]);
  const [taxCode, setTaxCode] = useState("");
  const [plu, setPlu] = useState("");
  const [trackBatches, setTrackBatches] = useState(false);
  const [barcodes, setBarcodes] = useState<BarcodeRow[]>([]);
  const [optionsText, setOptionsText] = useState("");
  const [parent, setParent] = useState<Product | null>(null);
  const [attributes, setAttributes] = useState<Record<string, string>>({});
  const [variants, setVariants] = useState<Product[]>([]);
  const [active, setActive] = useState(true);
  const [categoryId, setCategoryId] = useState<string>("none");
  const [categories, setCategories] = useState<Category[]>([]);
  // Which barcode the camera fills: the main one, or an extra row.
  const [scanFor, setScanFor] = useState<"main" | number | null>(null);
  const [busy, setBusy] = useState(false);
  const [limitMsg, setLimitMsg] = useState<string | null>(null);

  const fill = useCallback(
    (p: Product, asParent: boolean) => {
      setUnit(p.unit);
      setPrice(toMoneyInput(p.price, currency));
      setCost(p.cost ? toMoneyInput(p.cost, currency) : "");
      setMrp(p.mrp != null ? toMoneyInput(p.mrp, currency) : "");
      setTax(String(p.taxRateBps / 100));
      setTaxRateId(p.taxRateId ?? CUSTOM);
      setTaxCode(p.taxCode ?? "");
      setTrackBatches(p.trackBatches);
      setCategoryId(p.categoryId ?? "none");
      if (asParent) return;
      setName(p.name);
      setNameTouched(true);
      setSku(p.sku);
      setBarcode(p.barcode);
      setPlu(p.plu ?? "");
      setActive(p.active);
      setBarcodes(
        (p.barcodes ?? []).map((b) => ({
          barcode: b.barcode,
          label: b.label,
          packSize: String(b.packSize),
          price: b.price != null ? toMoneyInput(b.price, currency) : "",
        })),
      );
      setOptionsText((p.variantOptions ?? []).join(", "));
      setAttributes(p.attributes ?? {});
    },
    [currency],
  );

  useEffect(() => {
    navigation.setOptions({ title: id ? "Edit product" : newVariantOf ? "New variant" : "New product" });
    api.retail.categories(bid).then(setCategories, () => {});
    api.taxRates(bid).then((r) => setTaxRates(r.filter((x) => !x.archived)), () => {});
    const fail = (e: unknown) => {
      showError(e);
      router.back();
    };
    if (id) {
      api.retail.product(bid, id).then(async (p) => {
        fill(p, false);
        if (p.parentId) setParent(await api.retail.product(bid, p.parentId).catch(() => null));
        setLoaded(true);
      }, fail);
    } else if (newVariantOf) {
      api.retail.product(bid, newVariantOf).then((p) => {
        setParent(p);
        fill(p, true);
        setName(p.name);
        setAttributes(Object.fromEntries(p.variantOptions.map((o) => [o, ""])));
        setLoaded(true);
      }, fail);
    }
  }, [id, newVariantOf, bid, navigation, fill]);

  // A parent's variants (refreshed when coming back from adding one).
  const isParentProduct = !parent && splitOptions(optionsText).length > 0;
  useFocusEffect(
    useCallback(() => {
      if (!id) return;
      api.retail.products(bid, { parentId: id, limit: 200 }).then((p) => setVariants(p.items), () => {});
    }, [id, bid]),
  );

  const setAttr = (k: string, v: string) => {
    const next = { ...attributes, [k]: v };
    setAttributes(next);
    // New variants are named after the parent and their values until the name is typed.
    if (parent && !nameTouched) setName([parent.name, ...Object.values(next).filter(Boolean)].join(" "));
  };

  const priceMinor = parseMoney(price, currency);
  const costMinor = cost.trim() ? parseMoney(cost, currency) : 0;
  const mrpMinor = mrp.trim() ? parseMoney(mrp, currency) : null;
  const taxBps = Math.round(Number(tax.replace(",", ".") || "0") * 100);
  const rows = barcodes.map((b) => ({
    barcode: b.barcode.trim(),
    label: b.label.trim(),
    packSize: Number(b.packSize || "1"),
    price: b.price.trim() ? parseMoney(b.price, currency) : null,
  }));
  const rowsValid = rows.every((r) => r.barcode && Number.isInteger(r.packSize) && r.packSize >= 1 && (r.price == null || Number.isFinite(r.price)));
  const aboveMrp = mrpMinor != null && Number.isFinite(mrpMinor) && Number.isFinite(priceMinor) && priceMinor > mrpMinor;
  const valid =
    name.trim() &&
    Number.isFinite(priceMinor) &&
    priceMinor >= 0 &&
    Number.isFinite(costMinor) &&
    (mrpMinor == null || Number.isFinite(mrpMinor)) &&
    Number.isFinite(taxBps) &&
    taxBps >= 0 &&
    rowsValid &&
    (!parent || Object.values(attributes).every((v) => v.trim()));

  const save = async () => {
    const input: ProductInput = {
      name: name.trim(),
      sku: sku.trim(),
      barcode: barcode.trim(),
      unit,
      price: priceMinor,
      cost: costMinor,
      taxRateBps: taxRateId === CUSTOM ? taxBps : 0,
      taxRateId: taxRateId === CUSTOM ? null : taxRateId,
      taxCode: taxCode.trim(),
      mrp: mrpMinor,
      plu: plu.trim(),
      trackBatches,
      active,
      categoryId: categoryId === "none" ? null : categoryId,
      barcodes: rows,
      ...(parent
        ? { parentId: parent.id, attributes: Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, v.trim()])), variantOptions: [] }
        : { parentId: null, variantOptions: splitOptions(optionsText), attributes: {} }),
    };
    setBusy(true);
    try {
      if (id) await api.retail.updateProduct(bid, id, input);
      else await api.retail.createProduct(bid, input);
      refreshMe().catch(() => {});
      router.back();
    } catch (e) {
      if (isPlanLimit(e)) setLimitMsg(planLimitMessage(e));
      else showError(e, "Could not save product");
    } finally {
      setBusy(false);
    }
  };

  const remove = () =>
    Alert.alert("Delete product?", "Past sales keep their copy of the name and price.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          try {
            await api.retail.deleteProduct(bid, id!);
            refreshMe().catch(() => {});
            router.back();
          } catch (e) {
            showError(e, "Could not delete");
          }
        },
      },
    ]);

  if (!loaded) return <Loading />;
  const catOptions = ["none", ...categories.map((c) => c.id)];
  const catLabels = Object.fromEntries([["none", "None"], ...categories.map((c) => [c.id, c.name])]);
  const rateOptions = [...taxRates.map((r) => r.id), CUSTOM];
  const rateLabels = Object.fromEntries([...taxRates.map((r) => [r.id, r.name]), [CUSTOM, taxRates.length ? "Other %" : "Tax %"]]);
  const setRow = (i: number, patch: Partial<BarcodeRow>) => setBarcodes((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
      <ScrollView style={s.screen} contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
        <UsageBadge business={business} limit="retail.active_products" />
        {limitMsg ? <UpgradeNotice message={limitMsg} onDismiss={() => setLimitMsg(null)} /> : null}
        {parent ? (
          <Card style={{ gap: space.sm }}>
            <Muted>Variant of {parent.name}</Muted>
            {parent.variantOptions.map((o) => (
              <Field key={o} label={o} value={attributes[o] ?? ""} onChangeText={(v) => setAttr(o, v)} />
            ))}
          </Card>
        ) : null}
        <Field
          label="Name"
          value={name}
          onChangeText={(t) => {
            setName(t);
            setNameTouched(true);
          }}
          placeholder="Basmati rice"
        />
        <Text style={s.label}>Barcode</Text>
        <Row style={{ marginBottom: space.md }}>
          <TextInput
            value={barcode}
            onChangeText={setBarcode}
            keyboardType="number-pad"
            placeholder="Scan or type"
            placeholderTextColor={colors.muted}
            style={[s.input, { flex: 1 }]}
          />
          <Button title="Scan" onPress={() => setScanFor("main")} />
        </Row>
        <Field label="SKU" value={sku} onChangeText={setSku} autoCapitalize="characters" />
        <Text style={s.label}>Sold by</Text>
        <Chips options={UNITS} value={unit} onChange={setUnit} labels={{ each: "each (piece)" }} />
        <View style={{ height: space.md }} />
        <Row style={{ alignItems: "flex-start" }}>
          <View style={{ flex: 1 }}>
            <Field label={`Price${unit !== "each" ? ` per ${unit}` : ""} (${currency})`} value={price} onChangeText={setPrice} keyboardType="decimal-pad" />
          </View>
          <View style={{ flex: 1 }}>
            <Field label={`Cost (${currency})`} value={cost} onChangeText={setCost} keyboardType="decimal-pad" />
          </View>
          <View style={{ flex: 1 }}>
            <Field label={`MRP (${currency})`} value={mrp} onChangeText={setMrp} keyboardType="decimal-pad" placeholder="None" />
          </View>
        </Row>
        {aboveMrp ? (
          <Text style={{ color: colors.warning, marginTop: -space.sm }}>
            The price is above the printed MRP ({formatMoney(mrpMinor!, currency)}). Check it before saving.
          </Text>
        ) : null}
        <Text style={s.label}>Tax rate</Text>
        <Chips options={rateOptions} value={taxRateId} onChange={setTaxRateId} labels={rateLabels} />
        {taxRateId === CUSTOM ? <Field label="Tax %" value={tax} onChangeText={setTax} keyboardType="decimal-pad" /> : <View style={{ height: space.sm }} />}
        <Row style={{ alignItems: "flex-start" }}>
          <View style={{ flex: 1 }}>
            <Field label="Tax code" hint="Goods/services code printed on invoices" value={taxCode} onChangeText={setTaxCode} autoCapitalize="characters" />
          </View>
          <View style={{ flex: 1 }}>
            <Field label="PLU" hint="Item code on weighing-scale labels" value={plu} onChangeText={setPlu} keyboardType="number-pad" />
          </View>
        </Row>
        {categories.length ? (
          <>
            <Text style={s.label}>Category</Text>
            <Chips options={catOptions} value={categoryId} onChange={setCategoryId} labels={catLabels} />
          </>
        ) : null}
        <SwitchRow label="Track batches and expiry" value={trackBatches} onChange={setTrackBatches} />
        <SwitchRow label="Active (sold at the register)" value={active} onChange={setActive} />

        <Card style={{ gap: space.sm }}>
          <H2>Extra barcodes and packs</H2>
          <Muted>Another barcode for the same item (pack size 1), or a pack such as a case of 12 with its own price.</Muted>
          {barcodes.map((b, i) => (
            <View key={i} style={{ gap: space.xs, paddingVertical: space.sm, borderTopWidth: 1, borderColor: colors.border }}>
              <Row>
                <TextInput
                  value={b.barcode}
                  onChangeText={(t) => setRow(i, { barcode: t })}
                  placeholder="Barcode"
                  placeholderTextColor={colors.muted}
                  keyboardType="number-pad"
                  style={[s.input, { flex: 1 }]}
                />
                <Button title="Scan" variant="secondary" onPress={() => setScanFor(i)} />
                <Button title="✕" variant="ghost" onPress={() => setBarcodes((xs) => xs.filter((_, j) => j !== i))} />
              </Row>
              <Row>
                <TextInput
                  value={b.label}
                  onChangeText={(t) => setRow(i, { label: t })}
                  placeholder="Label (Case of 12)"
                  placeholderTextColor={colors.muted}
                  style={[s.input, { flex: 2 }]}
                />
                <TextInput
                  value={b.packSize}
                  onChangeText={(t) => setRow(i, { packSize: t })}
                  placeholder="Pack"
                  placeholderTextColor={colors.muted}
                  keyboardType="number-pad"
                  style={[s.input, { flex: 1 }]}
                />
                <TextInput
                  value={b.price}
                  onChangeText={(t) => setRow(i, { price: t })}
                  placeholder="Price"
                  placeholderTextColor={colors.muted}
                  keyboardType="decimal-pad"
                  style={[s.input, { flex: 1 }]}
                />
              </Row>
            </View>
          ))}
          {!rowsValid ? <Text style={{ color: colors.danger }}>Each row needs a barcode and a whole pack size of 1 or more.</Text> : null}
          <Button title="+ Add barcode or pack" variant="secondary" onPress={() => setBarcodes((xs) => [...xs, { barcode: "", label: "", packSize: "1", price: "" }])} />
        </Card>

        {!parent ? (
          <Card style={{ gap: space.sm }}>
            <H2>Variants</H2>
            <Field
              label="Options"
              hint='Comma separated, e.g. "Size, Colour". A product with options is a parent: its variants are sold, not it.'
              value={optionsText}
              onChangeText={setOptionsText}
            />
            {variants.map((v) => (
              <Pressable
                key={v.id}
                onPress={() => router.push({ pathname: "/products/edit", params: { id: v.id } })}
                style={{ paddingVertical: space.sm, borderTopWidth: 1, borderColor: colors.border }}
              >
                <Row style={{ justifyContent: "space-between" }}>
                  <View style={{ flex: 1 }}>
                    <Text style={[s.body, !v.active && { color: colors.muted }]}>{attributesText(v.attributes) || v.name}</Text>
                    <Muted>{[v.barcode, v.sku].filter(Boolean).join(" · ")}</Muted>
                  </View>
                  <Text style={s.body}>{formatMoney(v.price, currency)}</Text>
                  {v.aboveMrp ? <Badge text="Above MRP" tone="warning" /> : null}
                </Row>
              </Pressable>
            ))}
            {id && isParentProduct ? (
              <Button title="+ Add variant" variant="secondary" onPress={() => router.push({ pathname: "/products/edit", params: { parentId: id } })} />
            ) : isParentProduct ? (
              <Muted>Save the product first, then add its variants.</Muted>
            ) : null}
          </Card>
        ) : null}

        <Button title={id ? "Save" : "Create product"} big onPress={save} loading={busy} disabled={!valid} />
        {id ? <Button title="Delete" variant="danger" onPress={remove} /> : null}
        <Text style={[s.muted, { color: colors.muted }]}>Inactive products don't count towards the Free plan limit.</Text>
      </ScrollView>
      <Scanner
        visible={scanFor !== null}
        onClose={() => setScanFor(null)}
        onScan={(code) => {
          if (scanFor === "main") setBarcode(code);
          else if (typeof scanFor === "number") setRow(scanFor, { barcode: code });
        }}
        title="Scan product barcode"
      />
    </KeyboardAvoidingView>
  );
}
