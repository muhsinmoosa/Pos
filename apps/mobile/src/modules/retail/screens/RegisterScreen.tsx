import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, FlatList, Modal, Pressable, Text, TextInput, useWindowDimensions, Vibration, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import * as Crypto from "expo-crypto";
import { ApiError, type BillDiscount, type CatalogItem, type Customer, type HeldBill, type PaymentInput, type Sale, type SaleInput } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { CustomerPicker, creditLeft } from "../../../CustomerPicker";
import { isApprovalCancelled, useApproval } from "../../../approval";
import { loadCachedCatalog, searchCatalog, syncCatalog } from "../catalogCache";
import {
  addItem,
  addScaleLabel,
  cartTotals,
  fromHeldCart,
  lineEstimate,
  removeLine,
  setDiscount,
  setQty,
  toSaleLines,
  unitPrice,
  type CartLine,
  type HeldCart,
} from "../cart";
import { enqueueSale, flushOutbox, onSaleSynced } from "../outbox";
import { receiptFromSale, setCurrentReceipt } from "../receipt";
import { sellerFrom, type InvoiceDoc } from "../invoice";
import { useGrowthSettings } from "../growth";
import { attributesText, findInCache, isParent, lookupCode, useRetailSettings, type Found } from "../lookup";
import { VariantPicker } from "../pickers";
import { formatDateTime, formatMoney, formatQty, isWeighed, parseMoney, parseQty, toMoneyInput } from "../../../format";
import { errorMessage, isTransient, showError } from "../../../errors";
import { Scanner } from "../../../Scanner";
import { PaySheet } from "../PaySheet";
import { Prompt } from "../../../Prompt";
import { Button, Muted, Row, s } from "../../../ui";
import { colors, radius, space } from "../../../theme";

const STALE_MS = 5 * 60_000;

/** "10%" → percent of the bill, "50" → an amount. Null when empty or invalid. */
function parseBillDiscount(t: string, currency: string): BillDiscount | null {
  const x = t.trim();
  if (!x) return null;
  if (x.endsWith("%")) {
    const p = Number(x.slice(0, -1).replace(",", ".").trim());
    return Number.isFinite(p) && p > 0 && p <= 100 ? { percentBps: Math.round(p * 100) } : null;
  }
  const a = parseMoney(x, currency);
  return Number.isFinite(a) && a > 0 ? { amount: a } : null;
}

/** Errors the till explains itself; the rest go to showError. */
function saleErrorAlert(e: unknown) {
  if (e instanceof ApiError && e.status === 409 && e.body.field === "shift") {
    Alert.alert("Open a shift first", "This store takes money only during an open shift. Open your shift, then complete the sale.");
  } else if (e instanceof ApiError && e.status === 409 && e.body.field === "customerId") {
    Alert.alert("Over the credit limit", "The customer's credit left doesn't cover this. Take another payment method.");
  } else {
    showError(e, "Sale not completed");
  }
}

export function RegisterScreen() {
  const { store, business, currency, pricesIncludeTax } = useStore();
  const settings = useRetailSettings(store.businessId);
  const growth = useGrowthSettings(store.businessId);
  const approve = useApproval();
  const { width } = useWindowDimensions();
  const wide = width >= 900;
  const m = (n: number) => formatMoney(n, currency);

  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [query, setQuery] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [billDiscount, setBillDiscount] = useState<BillDiscount | null>(null);
  const [coupons, setCoupons] = useState<string[]>([]);
  const [heldBillId, setHeldBillId] = useState<string | null>(null);
  const [quote, setQuote] = useState<{ key: string; sale: Sale } | null>(null);
  const [quoteError, setQuoteError] = useState("");
  const [scanning, setScanning] = useState(false);
  const [paying, setPaying] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [qtyFor, setQtyFor] = useState<CartLine | null>(null);
  const [discountFor, setDiscountFor] = useState<CartLine | null>(null);
  const [variantParent, setVariantParent] = useState<CatalogItem | null>(null);
  const [ask, setAsk] = useState<"customer" | "billDiscount" | "coupon" | "hold" | "recall" | null>(null);
  const [held, setHeld] = useState<HeldBill[]>([]);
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

  const clearAll = useCallback(() => {
    setCart([]);
    setCustomer(null);
    setBillDiscount(null);
    setCoupons([]);
    setHeldBillId(null);
    setQuote(null);
    setQuoteError("");
  }, []);

  useEffect(() => {
    let alive = true;
    clearAll();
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
  }, [store.id, sync, clearAll]);

  useFocusEffect(
    useCallback(() => {
      if (syncedAt && Date.now() - new Date(syncedAt).getTime() > STALE_MS) sync();
    }, [syncedAt, sync]),
  );

  useEffect(() => onSaleSynced(() => sync()), [sync]); // stock changed

  // --- adding items
  const addFound = useCallback((f: Found) => {
    if (f.kind === "pack") setCart((c) => addItem(c, f.item, 1, f.pack));
    else if (f.kind === "scale") setCart((c) => addScaleLabel(c, f.item, f.code, f.quantity, f.price));
    else if (isParent(f.item)) {
      setScanning(false);
      setVariantParent(f.item);
    } else setCart((c) => addItem(c, f.item, 1));
  }, []);

  const add = useCallback((item: CatalogItem) => addFound({ kind: "product", item }), [addFound]);

  const addByCode = useCallback(
    async (code: string): Promise<boolean> => {
      const f = await lookupCode(store.id, catalog, code, settings?.scale ?? null);
      if (!f) {
        Vibration.vibrate(300);
        return false;
      }
      addFound(f);
      return true;
    },
    [catalog, store.id, settings, addFound],
  );

  const onScan = async (code: string) => {
    if (!(await addByCode(code))) Alert.alert("Not found", `No active product, pack or scale label matches ${code}.`);
  };

  const onSearchSubmit = async () => {
    const q = query.trim();
    if (!q) return;
    const results = searchCatalog(catalog, q, 2);
    if (/^\d{6,}$/.test(q) || findInCache(catalog, q, settings?.scale ?? null)) {
      if (await addByCode(q)) setQuery("");
      else Alert.alert("Not found", `No active product, pack or scale label matches ${q}.`);
    } else if (results.length === 1) {
      add(results[0]);
      setQuery("");
    }
    searchRef.current?.focus();
  };

  const results = useMemo(() => (query.trim() ? searchCatalog(catalog, query, 60) : []), [catalog, query]);
  const estimate = useMemo(
    () => cartTotals(cart, pricesIncludeTax, billDiscount, business?.roundTo ?? 0),
    [cart, pricesIncludeTax, billDiscount, business?.roundTo],
  );
  // A different cart is a different sale.
  useEffect(() => {
    saleId.current = Crypto.randomUUID();
  }, [cart, customer, billDiscount, coupons]);

  // --- the server's price (promotions, tax, round-off, approval) while online
  const quoteInput = useMemo(
    () => ({
      lines: toSaleLines(cart),
      ...(customer ? { customerId: customer.id } : {}),
      ...(billDiscount ? { billDiscount } : {}),
      ...(coupons.length ? { couponCodes: coupons } : {}),
    }),
    [cart, customer, billDiscount, coupons],
  );
  const quoteKey = useMemo(() => JSON.stringify(quoteInput), [quoteInput]);
  useEffect(() => {
    if (!cart.length) {
      setQuote(null);
      setQuoteError("");
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      api.retail.quote(store.id, quoteInput).then(
        (sale) => {
          if (!live) return;
          setQuote({ key: quoteKey, sale });
          setQuoteError("");
        },
        (e) => {
          if (!live) return;
          setQuote(null);
          // Offline: the till's own estimate stands.
          setQuoteError(isTransient(e) ? "" : errorMessage(e));
        },
      );
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [store.id, quoteInput, quoteKey, cart.length]);
  const q = quote?.key === quoteKey ? quote.sale : null;
  const qLines = q && q.lines.length === cart.length ? q.lines : null;
  const total = q?.total ?? estimate.total;

  // --- checkout
  const complete = async (payments: PaymentInput[]) => {
    const sale: SaleInput = {
      id: saleId.current,
      ...quoteInput,
      payments,
      occurredAt: new Date().toISOString(),
      ...(heldBillId ? { heldBillId } : {}),
    };
    setSubmitting(true);
    let receipt: InvoiceDoc;
    try {
      const created = await approve(
        (pin) => api.retail.createSale(store.id, pin ? { ...sale, approvalPin: pin } : sale),
        "This sale's discount",
      );
      receipt = receiptFromSale(created, store, business);
    } catch (e) {
      if (isApprovalCancelled(e) || !isTransient(e)) {
        setSubmitting(false);
        if (!isApprovalCancelled(e)) saleErrorAlert(e);
        return;
      }
      // Offline: keep the sale and send it later with the same id.
      await enqueueSale(store.id, sale, { total: estimate.total, items: cart.length });
      receipt = offlineReceipt(sale, payments);
    }
    setSubmitting(false);
    setPaying(false);
    clearAll();
    saleId.current = Crypto.randomUUID();
    setCurrentReceipt(receipt);
    router.push("/receipt");
    flushOutbox();
  };

  const offlineReceipt = (sale: SaleInput, payments: PaymentInput[]): InvoiceDoc => {
    const paidAmt = payments.reduce((a, p) => a + p.amount, 0);
    return {
      kind: "invoice",
      number: `PENDING-${sale.id.slice(0, 8).toUpperCase()}`,
      pending: true,
      occurredAt: sale.occurredAt!,
      seller: sellerFrom(business, store),
      storePhone: store.phone,
      customerName: customer?.name ?? "",
      customerPhone: customer?.phone ?? "",
      customerTaxId: customer?.taxId ?? "",
      placeOfSupply: customer?.region ?? "",
      lines: cart.map((l) => {
        const est = lineEstimate(l, pricesIncludeTax);
        return {
          name: l.item.name,
          attributes: l.item.attributes ?? {},
          quantity: l.pack ? l.quantity * l.pack.packSize : l.quantity,
          unit: l.item.unit,
          unitPrice: l.item.storePrice,
          pack: l.pack ? { label: l.pack.label, size: l.pack.packSize, count: l.quantity, price: unitPrice(l) } : null,
          mrp: l.item.mrp,
          taxCode: l.item.taxCode ?? "",
          taxRateName: "",
          promotions: [],
          discount: l.discount,
          tax: est.tax,
          total: est.total,
        };
      }),
      subtotal: estimate.subtotal,
      promoDiscount: 0,
      billDiscount: estimate.billDiscount,
      discount: estimate.discount,
      tax: estimate.tax,
      taxSummary: [],
      roundOff: estimate.roundOff,
      total: estimate.total,
      payments,
      paid: paidAmt,
      change: Math.max(0, paidAmt - estimate.total),
      refunded: 0,
      couponCodes: coupons,
      footer: business?.receiptFooter ?? "",
    };
  };

  // --- hold / recall
  const hold = async (label: string) => {
    setAsk(null);
    try {
      await api.retail.holdBill(store.id, {
        label: label.trim() || customer?.name || "",
        cart: { lines: cart, customer, bill: billDiscount, coupons, heldBillId: null } satisfies HeldCart,
        total,
      });
      clearAll();
    } catch (e) {
      showError(e, "Could not hold the bill");
    }
  };

  const openRecall = async () => {
    setAsk("recall");
    setHeld([]);
    try {
      setHeld(await api.retail.heldBills(store.id));
    } catch (e) {
      setAsk(null);
      showError(e, "Could not load held bills");
    }
  };

  const recall = async (h: HeldBill) => {
    const go = async () => {
      setAsk(null);
      try {
        const bill = await api.retail.recallBill(store.id, h.id);
        const c = fromHeldCart(bill.cart, catalog);
        setCart(c.lines);
        setCustomer(c.customer);
        setBillDiscount(c.bill);
        setCoupons(c.coupons);
        setHeldBillId(bill.id);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) Alert.alert("Already recalled", "Another till took this bill.");
        else showError(e, "Could not recall the bill");
      }
    };
    if (cart.length) {
      Alert.alert("Replace the current cart?", "Hold it first to keep it.", [
        { text: "Cancel", style: "cancel" },
        { text: "Replace", style: "destructive", onPress: go },
      ]);
    } else go();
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
            {item.parentId && Object.keys(item.attributes ?? {}).length ? ` (${attributesText(item.attributes)})` : ""}
          </Text>
          <Row style={{ justifyContent: "space-between" }}>
            <Muted>
              {isParent(item) ? "Choose a variant" : `${item.barcode || item.sku} · stock ${formatQty(item.stock, item.unit)}`}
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
      keyExtractor={(l) => l.key}
      ListEmptyComponent={<Muted>{"\n   "}Cart is empty. Scan a barcode or search to add items.</Muted>}
      renderItem={({ item: l, index }) => {
        const est = lineEstimate(l, pricesIncludeTax);
        const ql = qLines?.[index];
        const step = l.pack ? 1 : isWeighed(l.item.unit) ? (l.item.unit === "kg" || l.item.unit === "l" ? 0.1 : 50) : 1;
        const perUnit = l.pack ? unitPrice(l) / l.pack.packSize : l.item.storePrice;
        const aboveMrp = l.item.mrp != null && perUnit > l.item.mrp;
        const expired = l.item.trackBatches && l.item.expiredStock > 0 && l.item.stock - l.item.expiredStock < l.quantity * (l.pack?.packSize ?? 1);
        return (
          <View style={st.line}>
            <View style={{ flex: 1 }}>
              <Text style={[s.body, { fontWeight: "600" }]} numberOfLines={2}>
                {l.item.name}
                {l.pack ? ` · ${l.pack.label || `pack of ${l.pack.packSize}`}` : ""}
              </Text>
              {Object.keys(l.item.attributes ?? {}).length ? <Muted>{attributesText(l.item.attributes)}</Muted> : null}
              <Muted>
                {l.scanCode
                  ? l.labelPrice != null
                    ? `Scale label ${m(l.labelPrice)}`
                    : `Scale label ${formatQty(l.quantity, l.item.unit)} × ${m(l.item.storePrice)}`
                  : `${m(unitPrice(l))}${isWeighed(l.item.unit) && !l.pack ? `/${l.item.unit}` : ""}`}
                {l.discount ? `  · −${m(l.discount)}` : ""}
              </Muted>
              {ql?.promotions.map((p) => (
                <Text key={p.id} style={{ color: colors.success, fontSize: 14 }}>
                  {p.name} −{m(p.amount)}
                </Text>
              ))}
              {aboveMrp ? <Text style={{ color: colors.warning, fontSize: 14 }}>Price above MRP {m(l.item.mrp!)}</Text> : null}
              {expired ? (
                <Text style={{ color: colors.danger, fontSize: 14 }}>
                  {settings?.expiredPolicy === "block" ? "Only expired stock left: can't be sold" : "Includes expired stock"}
                </Text>
              ) : null}
              <Row style={{ gap: space.md, marginTop: 4 }}>
                <Pressable onPress={() => setDiscountFor(l)} hitSlop={6}>
                  <Text style={st.link}>{l.discount ? "Edit discount" : "Discount"}</Text>
                </Pressable>
                {l.scanCode ? (
                  <Pressable onPress={() => setCart((c) => removeLine(c, l.key))} hitSlop={6}>
                    <Text style={[st.link, { color: colors.danger }]}>Remove</Text>
                  </Pressable>
                ) : null}
              </Row>
            </View>
            <View style={{ alignItems: "flex-end", gap: space.xs }}>
              {l.scanCode ? null : (
                <Row>
                  <Pressable style={st.qtyBtn} onPress={() => setCart((c) => setQty(c, l.key, l.quantity - step))}>
                    <Text style={st.qtyBtnText}>−</Text>
                  </Pressable>
                  <Pressable onPress={() => setQtyFor(l)} style={st.qtyBox}>
                    <Text style={[s.body, { fontWeight: "700" }]}>{l.pack ? String(l.quantity) : formatQty(l.quantity, l.item.unit)}</Text>
                  </Pressable>
                  <Pressable style={st.qtyBtn} onPress={() => setCart((c) => setQty(c, l.key, l.quantity + step))}>
                    <Text style={st.qtyBtnText}>+</Text>
                  </Pressable>
                </Row>
              )}
              <Text style={[s.body, { fontWeight: "700" }]}>{m(ql?.total ?? est.total)}</Text>
            </View>
          </View>
        );
      }}
    />
  );

  const actions = (
    <Row style={{ flexWrap: "wrap", gap: space.md }}>
      <Pressable onPress={() => setAsk("customer")} hitSlop={6}>
        <Text style={st.link}>
          {customer ? `Customer: ${customer.name}${customer.creditLimit ? ` (credit ${m(creditLeft(customer))})` : ""}` : "+ Customer"}
        </Text>
      </Pressable>
      {customer ? (
        <Pressable onPress={() => setCustomer(null)} hitSlop={6}>
          <Text style={[st.link, { color: colors.danger }]}>✕</Text>
        </Pressable>
      ) : null}
      <Pressable onPress={() => setAsk("billDiscount")} hitSlop={6} disabled={!cart.length}>
        <Text style={[st.link, !cart.length && { color: colors.muted }]}>
          {billDiscount ? `Bill discount ${billDiscount.percentBps != null ? `${billDiscount.percentBps / 100}%` : m(billDiscount.amount ?? 0)}` : "Bill discount"}
        </Text>
      </Pressable>
      <Pressable onPress={() => setAsk("coupon")} hitSlop={6}>
        <Text style={st.link}>Coupon</Text>
      </Pressable>
      {coupons.map((c) => (
        <Pressable key={c} onPress={() => setCoupons((xs) => xs.filter((x) => x !== c))} hitSlop={6}>
          <Text style={[st.link, { color: colors.success }]}>{c} ✕</Text>
        </Pressable>
      ))}
      <Pressable onPress={() => setAsk("hold")} hitSlop={6} disabled={!cart.length}>
        <Text style={[st.link, !cart.length && { color: colors.muted }]}>Hold</Text>
      </Pressable>
      <Pressable onPress={openRecall} hitSlop={6}>
        <Text style={st.link}>Recall</Text>
      </Pressable>
    </Row>
  );

  const discountTotal = q ? q.discount : estimate.discount;
  const footer = (
    <View style={st.footer}>
      {actions}
      <Row style={{ justifyContent: "space-between" }}>
        <Muted>
          {cart.length} line(s)
          {q?.promoDiscount ? ` · promotions ${m(q.promoDiscount)}` : ""}
          {discountTotal ? ` · discount ${m(discountTotal)}` : ""} · tax {m(q?.tax ?? estimate.tax)}
          {pricesIncludeTax ? " incl." : ""}
          {(q?.roundOff ?? estimate.roundOff) ? ` · round-off ${m(q?.roundOff ?? estimate.roundOff)}` : ""}
        </Muted>
        <Muted>{syncing ? "Syncing…" : syncedAt ? `${catalog.length} products` : "Offline"}</Muted>
      </Row>
      {q?.needsApproval ? <Text style={{ color: colors.warning }}>The discount needs a manager's PIN at payment.</Text> : null}
      {quoteError ? <Text style={{ color: colors.danger }}>{quoteError}</Text> : null}
      {heldBillId ? <Muted>Recalled bill</Muted> : null}
      <Row style={{ gap: space.sm }}>
        <Button
          title="Clear"
          variant="danger"
          big
          disabled={!cart.length}
          onPress={() =>
            Alert.alert("Clear cart?", undefined, [
              { text: "Keep", style: "cancel" },
              { text: "Clear", style: "destructive", onPress: clearAll },
            ])
          }
        />
        <Button title={`Pay ${m(total)}`} big style={{ flex: 1 }} disabled={!cart.length} onPress={() => setPaying(true)} />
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
      <PaySheet
        visible={paying}
        total={total}
        currency={currency}
        busy={submitting}
        accountCredit={customer ? creditLeft(customer) : 0}
        customer={customer}
        growth={growth}
        refId={saleId.current}
        onClose={() => setPaying(false)}
        onComplete={complete}
      />
      <VariantPicker
        parent={variantParent}
        catalog={catalog}
        onClose={() => setVariantParent(null)}
        onPick={(v) => {
          setVariantParent(null);
          setCart((c) => addItem(c, v, 1));
          setQuery("");
        }}
      />
      <CustomerPicker
        visible={ask === "customer"}
        onClose={() => setAsk(null)}
        onPick={(c) => {
          setCustomer(c);
          setAsk(null);
        }}
      />
      <Prompt
        visible={!!qtyFor}
        title={qtyFor ? (qtyFor.pack ? "Packs" : `Quantity${isWeighed(qtyFor.item.unit) ? ` (${qtyFor.item.unit})` : ""}`) : ""}
        message={qtyFor?.item.name}
        initial={qtyFor ? String(qtyFor.quantity) : ""}
        keyboardType={qtyFor && isWeighed(qtyFor.item.unit) && !qtyFor.pack ? "decimal-pad" : "number-pad"}
        onCancel={() => setQtyFor(null)}
        onSubmit={(t) => {
          const n = parseQty(t);
          if (qtyFor && Number.isFinite(n)) {
            const ok = isWeighed(qtyFor.item.unit) && !qtyFor.pack ? n : Math.round(n);
            setCart((c) => setQty(c, qtyFor.key, ok));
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
            setCart((c) => setDiscount(c, discountFor.key, Math.min(d, gross)));
          }
          setDiscountFor(null);
        }}
      />
      <Prompt
        visible={ask === "billDiscount"}
        title="Bill discount"
        message="Off the whole bill: an amount, or a percentage like 5%. Leave empty to remove."
        initial={billDiscount ? (billDiscount.percentBps != null ? `${billDiscount.percentBps / 100}%` : toMoneyInput(billDiscount.amount ?? 0, currency)) : ""}
        keyboardType="default"
        onCancel={() => setAsk(null)}
        onSubmit={(t) => {
          setBillDiscount(parseBillDiscount(t, currency));
          setAsk(null);
        }}
      />
      <Prompt
        visible={ask === "coupon"}
        title="Coupon code"
        keyboardType="default"
        onCancel={() => setAsk(null)}
        onSubmit={(t) => {
          const c = t.trim().toUpperCase();
          if (c && !coupons.includes(c)) setCoupons((xs) => [...xs, c]);
          setAsk(null);
        }}
      />
      <Prompt visible={ask === "hold"} title="Hold bill" message="A name to find it again (optional)" keyboardType="default" onCancel={() => setAsk(null)} onSubmit={hold} />
      <Modal visible={ask === "recall"} animationType="slide" onRequestClose={() => setAsk(null)} presentationStyle="pageSheet">
        <View style={{ flex: 1, padding: space.lg, gap: space.md, backgroundColor: colors.bg }}>
          <Row style={{ justifyContent: "space-between" }}>
            <Text style={s.h2}>Held bills</Text>
            <Button title="Close" variant="ghost" onPress={() => setAsk(null)} />
          </Row>
          <FlatList
            data={held}
            keyExtractor={(h) => h.id}
            ListEmptyComponent={<Muted>No bills on hold.</Muted>}
            renderItem={({ item: h }) => (
              <Pressable onPress={() => recall(h)} style={{ paddingVertical: space.md, borderBottomWidth: 1, borderColor: colors.border }}>
                <Row style={{ justifyContent: "space-between" }}>
                  <View style={{ flex: 1 }}>
                    <Text style={s.body}>{h.label || "Bill"}</Text>
                    <Muted>
                      {formatDateTime(h.createdAt)} · {h.heldByName}
                    </Muted>
                  </View>
                  <Text style={[s.body, { fontWeight: "700" }]}>{m(h.total)}</Text>
                </Row>
              </Pressable>
            )}
          />
        </View>
      </Modal>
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
  link: { color: colors.primary, fontSize: 14, fontWeight: "600" as const },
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
