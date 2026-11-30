import { useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, ScrollView, Text, TextInput, View } from "react-native";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import type { Category, ProductInput, Unit } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { parseMoney, toMoneyInput } from "../../../format";
import { isPlanLimit, planLimitMessage, showError } from "../../../errors";
import { Scanner } from "../../../Scanner";
import { UpgradeNotice, UsageBadge } from "../../../UpgradeNotice";
import { Button, Chips, Field, Loading, Row, SwitchRow, s } from "../../../ui";
import { colors, space } from "../../../theme";

const UNITS: Unit[] = ["each", "kg", "g", "l", "ml"];

export function ProductEditScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const navigation = useNavigation();
  const { store, business, currency, refreshMe } = useStore();
  const bid = store.businessId;

  const [loaded, setLoaded] = useState(!id);
  const [name, setName] = useState("");
  const [sku, setSku] = useState("");
  const [barcode, setBarcode] = useState("");
  const [unit, setUnit] = useState<Unit>("each");
  const [price, setPrice] = useState("");
  const [cost, setCost] = useState("");
  const [tax, setTax] = useState("0");
  const [active, setActive] = useState(true);
  const [categoryId, setCategoryId] = useState<string>("none");
  const [categories, setCategories] = useState<Category[]>([]);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [limitMsg, setLimitMsg] = useState<string | null>(null);

  useEffect(() => {
    navigation.setOptions({ title: id ? "Edit product" : "New product" });
    api.retail.categories(bid).then(setCategories, () => {});
    if (!id) return;
    api.retail.product(bid, id).then(
      (p) => {
        setName(p.name);
        setSku(p.sku);
        setBarcode(p.barcode);
        setUnit(p.unit);
        setPrice(toMoneyInput(p.price, currency));
        setCost(p.cost ? toMoneyInput(p.cost, currency) : "");
        setTax(String(p.taxRateBps / 100));
        setActive(p.active);
        setCategoryId(p.categoryId ?? "none");
        setLoaded(true);
      },
      (e) => {
        showError(e);
        router.back();
      },
    );
  }, [id, bid, currency, navigation]);

  const priceMinor = parseMoney(price, currency);
  const costMinor = cost.trim() ? parseMoney(cost, currency) : 0;
  const taxBps = Math.round(Number(tax.replace(",", ".") || "0") * 100);
  const valid = name.trim() && Number.isFinite(priceMinor) && priceMinor >= 0 && Number.isFinite(costMinor) && Number.isFinite(taxBps) && taxBps >= 0;

  const save = async () => {
    const input: ProductInput = {
      name: name.trim(),
      sku: sku.trim(),
      barcode: barcode.trim(),
      unit,
      price: priceMinor,
      cost: costMinor,
      taxRateBps: taxBps,
      active,
      categoryId: categoryId === "none" ? null : categoryId,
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

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
      <ScrollView style={s.screen} contentContainerStyle={[s.content, { maxWidth: 640, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
        <UsageBadge business={business} limit="retail.active_products" />
        {limitMsg ? <UpgradeNotice message={limitMsg} onDismiss={() => setLimitMsg(null)} /> : null}
        <Field label="Name" value={name} onChangeText={setName} placeholder="Basmati rice" />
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
          <Button title="Scan" onPress={() => setScanning(true)} />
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
            <Field label="Tax %" value={tax} onChangeText={setTax} keyboardType="decimal-pad" />
          </View>
        </Row>
        {categories.length ? (
          <>
            <Text style={s.label}>Category</Text>
            <Chips options={catOptions} value={categoryId} onChange={setCategoryId} labels={catLabels} />
          </>
        ) : null}
        <SwitchRow label="Active (sold at the register)" value={active} onChange={setActive} />
        <Button title={id ? "Save" : "Create product"} big onPress={save} loading={busy} disabled={!valid} />
        {id ? <Button title="Delete" variant="danger" onPress={remove} /> : null}
        <Text style={[s.muted, { color: colors.muted }]}>
          Inactive products don't count towards the Free plan limit.
        </Text>
      </ScrollView>
      <Scanner visible={scanning} onClose={() => setScanning(false)} onScan={setBarcode} title="Scan product barcode" />
    </KeyboardAvoidingView>
  );
}
