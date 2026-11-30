import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, FlatList, Pressable, Text, TextInput, useWindowDimensions, Vibration, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import * as Crypto from "expo-crypto";
import type { CatalogItem, PaymentInput, SaleInput } from "@pos/api-client";
import { api } from "../../src/api";
import { useStore } from "../../src/session";
import { findByBarcode, loadCachedCatalog, searchCatalog, syncCatalog } from "../../src/catalogCache";
import { addItem, cartTotals, lineEstimate, setDiscount, setQty, type CartLine } from "../../src/cart";
import { enqueueSale, flushOutbox, onSaleSynced } from "../../src/outbox";
import { receiptFromSale, setCurrentReceipt, type ReceiptData } from "../../src/receipt";
import { formatMoney, formatQty, isWeighed, parseMoney, parseQty, toMoneyInput } from "../../src/format";
import { isTransient, showError } from "../../src/errors";
import { Scanner } from "../../src/Scanner";
import { PaySheet } from "../../src/PaySheet";
import { Prompt } from "../../src/Prompt";
import { Button, Muted, Row, s } from "../../src/ui";
import { colors, radius, space } from "../../src/theme";

const STALE_MS = 5 * 60_000;

export default function Register() {
  const { store, currency, pricesIncludeTax } = useStore();
  const { width } = useWindowDimensions();
  const wide = width >= 900;
  const m = (n: number) => formatMoney(n, currency);

  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [query, setQuery] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [scanning, setScanning] = useState(false);
  const [paying, setPaying] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [qtyFor, setQtyFor] = useState<CartLine | null>(null);
  const [discountFor, setDiscountFor] = useState<CartLine | null>(null);
  // One id per checkout: retrying after an error can never create a second sale.
  const saleId = useRef(Crypto.randomUUID());
  const searchRef = useRef<React.ComponentRef<typeof TextInput>>(null);

  // --- catalog: cache first, then network
  const sync = useCallback(async () => {
    setSyncing(true);
    try {
      const c = await syncCatalog(store.id);
      setCatalog(c.items);
      setSyncedAt(c.syncedAt);
    } catch (e) {
      if (!isTransient(e)) showError(e, "Could not load products");
    } finally {
      setSyncing(false);
    }
  }, [store.id]);

  useEffect(() => {
    let alive = true;
    setCart([]);
    loadCachedCatalog(store.id).then((c) => {
      if (!alive) return;
      if (c) {
        setCatalog(c.items);
        setSyncedAt(c.syncedAt);
      } else {
        setCatalog([]);
        setSyncedAt(null);
      }
      sync();
    });
    return () => {
      alive = false;
    };
  }, [store.id, sync]);

  useFocusEffect(
    useCallback(() => {
      if (syncedAt && Date.now() - new Date(syncedAt).getTime() > STALE_MS) sync();
    }, [syncedAt, sync]),
  );

  useEffect(() => onSaleSynced(() => sync()), [sync]); // stock changed

  // --- adding items
  const add = useCallback(
    (item: CatalogItem) => {
      setCart((c) => addItem(c, item, 1));
    },
    [],
  );

  const addByCode = useCallback(
    async (code: string): Promise<boolean> => {
      let item = findByBarcode(catalog, code);
      if (!item) {
        try {
          const page = await api.catalog(store.id, { barcode: code.trim(), limit: 1 });
          item = page.items[0];
        } catch {
          // offline: only the cached catalog is available
        }
      }
      if (!item) {
        Vibration.vibrate(300);
        return false;
      }
      add(item);
      return true;
    },
    [catalog, store.id, add],
  );

  const onScan = async (code: string) => {
    if (!(await addByCode(code))) Alert.alert("Not found", `No active product with barcode ${code}.`);
  };

  const onSearchSubmit = async () => {
    const q = query.trim();
    if (!q) return;
    const results = searchCatalog(catalog, q, 2);
    if (findByBarcode(catalog, q) || /^\d{6,}$/.test(q)) {
      if (await addByCode(q)) setQuery("");
      else Alert.alert("Not found", `No active product with barcode ${q}.`);
    } else if (results.length === 1) {
      add(results[0]);
      setQuery("");
    }
    searchRef.current?.focus();
  };

  const results = useMemo(() => (query.trim() ? searchCatalog(catalog, query, 60) : []), [catalog, query]);
  const totals = useMemo(() => cartTotals(cart, pricesIncludeTax), [cart, pricesIncludeTax]);
  // A different cart is a different sale.
  useEffect(() => {
    saleId.current = Crypto.randomUUID();
  }, [cart]);

  // --- checkout
  const complete = async (payments: PaymentInput[]) => {
    const sale: SaleInput = {
      id: saleId.current,
      lines: cart.map((l) => ({ productId: l.item.id, quantity: l.quantity, ...(l.discount ? { discount: l.discount } : {}) })),
      payments,
      occurredAt: new Date().toISOString(),
    };
    setSubmitting(true);
    let receipt: ReceiptData;
    try {
      const created = await api.createSale(store.id, sale);
      receipt = receiptFromSale(created);
    } catch (e) {
      if (!isTransient(e)) {
        setSubmitting(false);
        showError(e, "Sale not completed");
        return;
      }
      // Offline: keep the sale and send it later with the same id.
      await enqueueSale(store.id, sale, { total: totals.total, items: cart.length });
      const paidAmt = payments.reduce((a, p) => a + p.amount, 0);
      receipt = {
        receiptNo: `PENDING-${sale.id.slice(0, 8).toUpperCase()}`,
        pending: true,
        occurredAt: sale.occurredAt!,
        lines: cart.map((l) => {
          const est = lineEstimate(l, pricesIncludeTax);
          return { name: l.item.name, quantity: l.quantity, unit: l.item.unit, unitPrice: l.item.storePrice, discount: l.discount, total: est.total };
        }),
        subtotal: totals.subtotal,
        discount: totals.discount,
        tax: totals.tax,
        total: totals.total,
        payments,
        paid: paidAmt,
        change: Math.max(0, paidAmt - totals.total),
      };
    }
    setSubmitting(false);
    setPaying(false);
    setCart([]);
    saleId.current = Crypto.randomUUID();
    setCurrentReceipt(receipt);
    router.push("/receipt");
    flushOutbox();
  };

  // --- UI pieces
  const searchBar = (
    <Row style={{ margin: space.md, gap: space.sm }}>
      <TextInput
        ref={searchRef}
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={onSearchSubmit}
        placeholder="Search name, SKU or type barcode"
        placeholderTextColor={colors.muted}
        returnKeyType="search"
        autoCorrect={false}
        blurOnSubmit={false}
        style={[s.input, { flex: 1 }]}
      />
      <Button title="Scan" onPress={() => setScanning(true)} style={{ minWidth: 88 }} />
    </Row>
  );

  const resultList = (
    <FlatList
      data={results}
      keyExtractor={(i) => i.id}
      keyboardShouldPersistTaps="handled"
      numColumns={wide ? 2 : 1}
      key={wide ? "w" : "n"}
      ListEmptyComponent={
        query.trim() ? (
          <Muted>{"  "}No matches{catalog.length ? "" : " — catalog not downloaded yet"}.</Muted>
        ) : wide ? (
          <Muted>{"  "}Scan or search to add items.</Muted>
        ) : undefined
      }
      renderItem={({ item }) => (
        <Pressable
          style={({ pressed }) => [st.result, wide && { flex: 1 }, pressed && { backgroundColor: colors.chip }]}
          onPress={() => {
            add(item);
            if (!wide) setQuery("");
          }}
        >
          <Text style={s.body} numberOfLines={2}>
            {item.name}
          </Text>
          <Row style={{ justifyContent: "space-between" }}>
            <Muted>
              {item.barcode || item.sku} · stock {formatQty(item.stock, item.unit)}
            </Muted>
            <Text style={[s.body, { fontWeight: "700" }]}>
              {m(item.storePrice)}
              {isWeighed(item.unit) ? `/${item.unit}` : ""}
            </Text>
          </Row>
        </Pressable>
      )}
    />
  );

  const cartList = (
    <FlatList
      data={cart}
      keyExtractor={(l) => l.item.id}
      ListEmptyComponent={<Muted>{"\n   "}Cart is empty. Scan a barcode or search to add items.</Muted>}
      renderItem={({ item: l }) => {
        const est = lineEstimate(l, pricesIncludeTax);
        const step = isWeighed(l.item.unit) ? (l.item.unit === "kg" || l.item.unit === "l" ? 0.1 : 50) : 1;
        return (
          <View style={st.line}>
            <View style={{ flex: 1 }}>
              <Text style={[s.body, { fontWeight: "600" }]} numberOfLines={2}>
                {l.item.name}
              </Text>
              <Muted>
                {m(l.item.storePrice)}
                {isWeighed(l.item.unit) ? `/${l.item.unit}` : ""}
                {l.discount ? `  · −${m(l.discount)}` : ""}
              </Muted>
              <Pressable onPress={() => setDiscountFor(l)} hitSlop={6}>
                <Text style={{ color: colors.primary, fontSize: 14, marginTop: 4 }}>{l.discount ? "Edit discount" : "Discount"}</Text>
              </Pressable>
            </View>
            <View style={{ alignItems: "flex-end", gap: space.xs }}>
              <Row>
                <Pressable style={st.qtyBtn} onPress={() => setCart((c) => setQty(c, l.item.id, l.quantity - step))}>
                  <Text style={st.qtyBtnText}>−</Text>
                </Pressable>
                <Pressable onPress={() => setQtyFor(l)} style={st.qtyBox}>
                  <Text style={[s.body, { fontWeight: "700" }]}>{formatQty(l.quantity, l.item.unit)}</Text>
                </Pressable>
                <Pressable style={st.qtyBtn} onPress={() => setCart((c) => setQty(c, l.item.id, l.quantity + step))}>
                  <Text style={st.qtyBtnText}>+</Text>
                </Pressable>
              </Row>
              <Text style={[s.body, { fontWeight: "700" }]}>{m(est.total)}</Text>
            </View>
          </View>
        );
      }}
    />
  );

  const footer = (
    <View style={st.footer}>
      <Row style={{ justifyContent: "space-between" }}>
        <Muted>
          {cart.length} line(s){totals.discount ? ` · discount ${m(totals.discount)}` : ""} · tax {m(totals.tax)}
          {pricesIncludeTax ? " incl." : ""}
        </Muted>
        <Muted>{syncing ? "Syncing…" : syncedAt ? `${catalog.length} products` : "Offline"}</Muted>
      </Row>
      <Row style={{ gap: space.sm }}>
        <Button
          title="Clear"
          variant="danger"
          big
          disabled={!cart.length}
          onPress={() =>
            Alert.alert("Clear cart?", undefined, [
              { text: "Keep", style: "cancel" },
              { text: "Clear", style: "destructive", onPress: () => setCart([]) },
            ])
          }
        />
        <Button title={`Pay ${m(totals.total)}`} big style={{ flex: 1 }} disabled={!cart.length} onPress={() => setPaying(true)} />
      </Row>
    </View>
  );

  return (
    <View style={s.screen}>
      {wide ? (
        <View style={{ flex: 1, flexDirection: "row" }}>
          <View style={{ flex: 1, borderRightWidth: 1, borderRightColor: colors.border }}>
            {searchBar}
            {resultList}
          </View>
          <View style={{ width: Math.min(520, width * 0.45) }}>
            {cartList}
            {footer}
          </View>
        </View>
      ) : (
        <View style={{ flex: 1 }}>
          {searchBar}
          {query.trim() ? <View style={{ flex: 1 }}>{resultList}</View> : <View style={{ flex: 1 }}>{cartList}</View>}
          {footer}
        </View>
      )}

      <Scanner visible={scanning} continuous onClose={() => setScanning(false)} onScan={onScan} title="Scan items" />
      <PaySheet visible={paying} total={totals.total} currency={currency} busy={submitting} onClose={() => setPaying(false)} onComplete={complete} />
      <Prompt
        visible={!!qtyFor}
        title={qtyFor ? `Quantity${isWeighed(qtyFor.item.unit) ? ` (${qtyFor.item.unit})` : ""}` : ""}
        message={qtyFor?.item.name}
        initial={qtyFor ? String(qtyFor.quantity) : ""}
        keyboardType={qtyFor && isWeighed(qtyFor.item.unit) ? "decimal-pad" : "number-pad"}
        onCancel={() => setQtyFor(null)}
        onSubmit={(t) => {
          const q = parseQty(t);
          if (qtyFor && Number.isFinite(q)) {
            const ok = isWeighed(qtyFor.item.unit) ? q : Math.round(q);
            setCart((c) => setQty(c, qtyFor.item.id, ok));
          }
          setQtyFor(null);
        }}
      />
      <Prompt
        visible={!!discountFor}
        title="Line discount"
        message={discountFor ? `${discountFor.item.name} — amount off, or a percentage like 10%` : ""}
        initial={discountFor?.discount ? toMoneyInput(discountFor.discount, currency) : ""}
        keyboardType="default"
        onCancel={() => setDiscountFor(null)}
        onSubmit={(t) => {
          if (discountFor) {
            const gross = lineEstimate({ ...discountFor, discount: 0 }, pricesIncludeTax).gross;
            const pct = t.trim().endsWith("%");
            let d = pct ? Math.round((gross * Number(t.replace("%", "").trim())) / 100) : parseMoney(t || "0", currency);
            if (!Number.isFinite(d) || d < 0) d = 0;
            setCart((c) => setDiscount(c, discountFor.item.id, Math.min(d, gross)));
          }
          setDiscountFor(null);
        }}
      />
    </View>
  );
}

const st = {
  result: {
    backgroundColor: colors.card,
    marginHorizontal: space.md,
    marginBottom: space.sm,
    padding: space.md,
    borderRadius: radius,
    borderWidth: 1,
    borderColor: colors.border,
    minHeight: 64,
    gap: 4,
  },
  line: {
    flexDirection: "row" as const,
    backgroundColor: colors.card,
    padding: space.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    gap: space.sm,
  },
  qtyBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: colors.chip,
    alignItems: "center" as const,
    justifyContent: "center" as const,
  },
  qtyBtnText: { fontSize: 26, color: colors.primary, fontWeight: "700" as const },
  qtyBox: { minWidth: 64, alignItems: "center" as const, paddingHorizontal: 4, paddingVertical: 12 },
  footer: { padding: space.md, gap: space.sm, backgroundColor: colors.card, borderTopWidth: 1, borderTopColor: colors.border },
};
