import {
  ApiError,
  parseMoney,
  toMoneyInput,
  type BillDiscount,
  type CatalogItem,
  type Customer,
  type HeldBill,
  type PaymentInput,
  type Sale,
  type SaleInput,
} from "@pos/api-client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CustomerPicker, creditLeft } from "../../components/CustomerPicker";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { searchCatalog, useCatalog } from "./catalog";
import { outbox } from "./outbox";
import { api, errorMessage, isRetryable, uuid } from "../../lib/api";
import { isApprovalCancelled, useApproval } from "../../lib/approval";
import { dateTime, isFractionalUnit, money, pct, qty, roundQty } from "../../lib/format";
import { useSession } from "../../lib/session";
import { readJSON, writeJSON } from "../../lib/storage";
import { invoiceHtml, printInvoice, sellerNow, tookCash } from "./invoice";
import { DocPreview, PrintDocButton, SendBillButton } from "./InvoiceView";
import { deviceConfig } from "../../lib/hardware/config";
import { showOnCustomerDisplay } from "../../lib/hardware/display";
import { openDrawer } from "../../lib/hardware/print";
import { scaleSupported, watchScale, type Weight } from "../../lib/hardware/scale";
import { PayModal } from "./PayModal";
import {
  aboveMrp,
  baseQty,
  estimateCart,
  grossOf,
  isParent,
  lineInput,
  newLine,
  rateBpsOf,
  resolveCode,
  saleError,
  unitPriceOf,
  useTillSetup,
  variantLabel,
  type CartLine,
  type Resolved,
} from "./till";
import { VariantPicker } from "./VariantPicker";

export type { CartLine } from "./till";

/** The bill as the till keeps it (also what a held bill stores). */
interface CartState {
  lines: CartLine[];
  customer: Customer | null;
  bill: BillDiscount | null;
  coupons: string[];
  /** Recalled from hold: the sale finishes it. */
  heldBillId: string | null;
}

const EMPTY: CartState = { lines: [], customer: null, bill: null, coupons: [], heldBillId: null };
const cartKey = (sid: string) => `pos.cart.${sid}`;
const AUTO_PRINT_KEY = "pos.autoPrint";

/** Reads a stored or held cart (older tills stored just the lines array). */
function toCart(v: unknown): CartState {
  if (Array.isArray(v)) return { ...EMPTY, lines: v as CartLine[] };
  if (v && typeof v === "object" && Array.isArray((v as CartState).lines)) return { ...EMPTY, ...(v as CartState) };
  return EMPTY;
}

export function RegisterPage() {
  const { store, business, currency, pricesIncludeTax, me } = useSession();
  const sid = store?.id ?? null;
  const bid = business?.id;
  const catalog = useCatalog(sid);
  const { settings, rates } = useTillSetup(bid);
  const approve = useApproval();
  const qc = useQueryClient();

  const [cart, setCart] = useState<CartState>(() => (sid ? toCart(readJSON<unknown>(cartKey(sid), null)) : EMPTY));
  const { lines, customer, bill, coupons } = cart;
  const setLines = useCallback(
    (f: (cur: CartLine[]) => CartLine[]) => setCart((c) => ({ ...c, lines: f(c.lines) })),
    [],
  );
  const [selected, setSelected] = useState(0);
  const [query, setQuery] = useState("");
  const [hi, setHi] = useState(0);
  const [flash, setFlash] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [weigh, setWeigh] = useState<CatalogItem | null>(null);
  // Re-weighing a loose line already in the cart (with a scale).
  const [reweigh, setReweigh] = useState<number | null>(null);
  // Bumped when a UPI QR window closes, so the customer display shows the cart again.
  const [displayTick, setDisplayTick] = useState(0);
  const [variantOf, setVariantOf] = useState<{ item: CatalogItem; quantity?: number } | null>(null);
  const [paying, setPaying] = useState(false);
  const [picking, setPicking] = useState(false);
  const [holding, setHolding] = useState(false);
  const [recalling, setRecalling] = useState(false);
  const [done, setDone] = useState<{ sale: Sale; pending: boolean } | null>(null);
  const [autoPrint, setAutoPrint] = useState(() => readJSON<boolean>(AUTO_PRINT_KEY, false));
  // One id per bill: a retried submit (after a PIN, or a lost answer) can't sell twice.
  const saleId = useRef(uuid());
  const searchRef = useRef<HTMLInputElement>(null);
  const modalOpen = paying || !!done || !!weigh || reweigh != null || !!variantOf || picking || holding || recalling;

  // Cart survives restarts (per store).
  useEffect(() => {
    setCart(sid ? toCart(readJSON<unknown>(cartKey(sid), null)) : EMPTY);
  }, [sid]);
  useEffect(() => {
    if (sid) writeJSON(cartKey(sid), cart.lines.length || cart.customer || cart.heldBillId ? cart : undefined);
  }, [sid, cart]);

  const focusSearch = useCallback(() => {
    requestAnimationFrame(() => searchRef.current?.focus());
  }, []);
  useEffect(() => {
    if (!modalOpen) focusSearch();
  }, [modalOpen, focusSearch]);

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 3000);
    return () => clearTimeout(t);
  }, [flash]);

  const results = useMemo(() => searchCatalog(catalog.items, query), [catalog.items, query]);
  useEffect(() => setHi(0), [query]);

  // The customer's latest balance (the cart keeps the one picked).
  const cust = useQuery({
    queryKey: ["customer", bid, customer?.id],
    queryFn: () => api.customer(bid!, customer!.id),
    enabled: !!bid && !!customer,
  });
  const liveCustomer = cust.data ?? customer;

  // Local estimate (offline), then the server's quote when it answers for this exact cart.
  const estimate = useMemo(
    () => estimateCart(lines, { rates, pricesIncludeTax, bill, roundTo: business?.roundTo }),
    [lines, rates, pricesIncludeTax, bill, business?.roundTo],
  );
  const quoteInput = useMemo(
    () =>
      lines.length
        ? {
            lines: lines.map(lineInput),
            customerId: customer?.id,
            billDiscount: bill ?? undefined,
            couponCodes: coupons.length ? coupons : undefined,
          }
        : null,
    [lines, customer?.id, bill, coupons],
  );
  const quoteKey = JSON.stringify(quoteInput);
  const [quoted, setQuoted] = useState<{ key: string; sale: Sale | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!quoteInput || !sid) return;
    let stale = false;
    const t = setTimeout(() => {
      api.retail.quote(sid, quoteInput).then(
        (sale) => !stale && setQuoted({ key: quoteKey, sale, error: null }),
        // Offline: keep the estimate. A 4xx (bad coupon, expired stock…) is worth showing.
        (e) => !stale && setQuoted({ key: quoteKey, sale: null, error: e instanceof ApiError ? errorMessage(e) : null }),
      );
    }, 300);
    return () => {
      stale = true;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey, sid]);
  const current = quoted?.key === quoteKey ? quoted : null;
  const quote = current?.sale && current.sale.lines.length === lines.length ? current.sale : null;

  const totals = quote
    ? { subtotal: quote.subtotal, discount: quote.discount, tax: quote.tax, roundOff: quote.roundOff, total: quote.total }
    : estimate;
  const items = lines.reduce((s, l) => s + (l.item.unit === "each" ? baseQty(l) : 1), 0);
  // Offline the till can only guess whether the discounts need a manager (the server decides when it syncs).
  const discountBps = estimate.subtotal ? Math.round((estimate.discount * 10000) / estimate.subtotal) : 0;
  const needsPin = quote ? !!quote.needsApproval : !!settings && discountBps > settings.discountApprovalBps;
  const left = liveCustomer && liveCustomer.creditLimit > 0 ? creditLeft(liveCustomer) : 0;

  // The customer display follows the cart; it clears once the sale is done.
  useEffect(() => {
    if (!store) return;
    if (!lines.length) return showOnCustomerDisplay(null);
    showOnCustomerDisplay({
      storeName: store.name,
      currency,
      lines: lines.map((l, i) => ({
        name: l.item.name,
        qty: l.pack && l.pack.packSize > 1 ? `${qty(l.quantity)} × ${l.pack.label || l.pack.packSize}` : qty(baseQty(l), l.item.unit),
        total: quote ? quote.lines[i].total : estimate.lines[i].total,
      })),
      total: totals.total,
      message: paying ? `Please pay ${money(totals.total, currency)}` : undefined,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, quote, estimate, totals.total, paying, displayTick, store?.name, currency]);
  useEffect(() => () => showOnCustomerDisplay(null), []);
  const scaleOn = deviceConfig().scale.enabled && scaleSupported();
  const sel = lines[selected];
  const canReweigh = scaleOn && !!sel && isWeighed(sel.item.unit) && !sel.pack && !sel.scanCode;

  const addLine = useCallback(
    (line: CartLine) => {
      setLines((cur) => {
        const idx = line.scanCode
          ? -1
          : cur.findIndex(
              (l) => l.item.id === line.item.id && !l.scanCode && (l.pack?.id ?? null) === (line.pack?.id ?? null) && !isFractionalUnit(l.item.unit),
            );
        if (idx >= 0) {
          const next = [...cur];
          next[idx] = { ...next[idx], quantity: roundQty(next[idx].quantity + line.quantity) };
          setSelected(idx);
          return next;
        }
        setSelected(cur.length);
        return [...cur, line];
      });
      const it = line.item;
      const notes: string[] = [];
      if (aboveMrp(it)) notes.push(`price is above MRP ${money(it.mrp!, currency)}`);
      if (it.expiredStock > 0 && it.stock - it.expiredStock <= 0) notes.push("only expired stock left");
      else if (it.expiredStock > 0) notes.push(`${qty(it.expiredStock, it.unit)} expired in stock`);
      setFlash(
        notes.length
          ? { kind: "error", text: `${it.name}: ${notes.join("; ")}` }
          : { kind: "ok", text: `${it.name}${line.pack && line.pack.packSize > 1 ? ` (${line.pack.label || `pack of ${line.pack.packSize}`})` : ""} — ${money(unitPriceOf(line), currency)}` },
      );
    },
    [currency, setLines],
  );

  /** Adds an item: parents ask for a variant, loose (kg/l) items ask for the weight unless a quantity was typed. */
  const pick = useCallback(
    (item: CatalogItem, quantity?: number) => {
      setQuery("");
      if (isParent(item)) setVariantOf({ item, quantity });
      else if (quantity == null && isFractionalUnit(item.unit)) setWeigh(item);
      else addLine(newLine({ item, pack: null }, quantity ?? 1));
    },
    [addLine],
  );

  const addResolved = (r: Resolved, mult?: number) => {
    setQuery("");
    if (r.scanCode) {
      if (!r.quantity) return setFlash({ kind: "error", text: "Can't read the weight on that label" });
      return addLine(newLine(r));
    }
    if (r.pack) return addLine(newLine(r, mult ?? 1));
    pick(r.item, mult);
  };

  const submitSearch = async () => {
    const raw = query.trim();
    if (!raw || !sid) return;
    const m = raw.match(/^(\d+(?:\.\d{1,3})?)\s*\*\s*(.+)$/);
    const mult = m ? Number(m[1]) : undefined;
    const code = (m ? m[2] : raw).trim();
    // A list item highlighted by the arrow keys wins over a typed name.
    if (!m && results.length && hi > 0) return pick(results[hi]);
    const local = await resolveCode(code, catalog, settings, null);
    if (local) return addResolved(local, mult);
    const list = m ? searchCatalog(catalog.items, code) : results;
    if (list.length && (list.length === 1 || !m)) return pick(list[Math.min(hi, list.length - 1)], mult);
    // Not in the local cache (new since the last sync, or a label only the server reads): ask it.
    try {
      const r = await resolveCode(code, catalog, settings, sid);
      if (r) return addResolved(r, mult);
    } catch (e) {
      setQuery("");
      return setFlash({ kind: "error", text: errorMessage(e) });
    }
    setFlash({ kind: "error", text: `No product for “${code}”` });
    setQuery("");
  };

  const updateLine = (i: number, patch: Partial<CartLine>) => setLines((cur) => cur.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const removeLine = (i: number) => {
    setLines((cur) => cur.filter((_, j) => j !== i));
    setSelected((s) => Math.max(0, Math.min(s, lines.length - 2)));
  };
  const step = (i: number, dir: 1 | -1) => {
    const l = lines[i];
    if (!l || l.scanCode) return;
    const inc = isFractionalUnit(l.item.unit) && !l.pack ? 0.1 : 1;
    const q = roundQty(l.quantity + dir * inc);
    if (q <= 0) removeLine(i);
    else updateLine(i, { quantity: q });
  };

  const resetCart = useCallback(() => {
    setCart(EMPTY);
    setSelected(0);
    saleId.current = uuid();
  }, []);
  const clearCart = useCallback(() => {
    if (!lines.length && !customer) return;
    if (lines.length > 1 && !confirm(cart.heldBillId ? "Clear this recalled bill? It is no longer on hold." : "Clear the whole cart?")) return;
    resetCart();
  }, [lines.length, customer, cart.heldBillId, resetCart]);

  // Global shortcuts: F2 search, F4 customer, F8 hold, F9 pay, Esc clear.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modalOpen) return;
      if (e.key === "F2") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key === "F4") {
        e.preventDefault();
        setPicking(true);
      } else if (e.key === "F8") {
        e.preventDefault();
        if (lines.length) setHolding(true);
        else setRecalling(true);
      } else if (e.key === "F9") {
        e.preventDefault();
        if (lines.length) setPaying(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (query) setQuery("");
        else clearCart();
        focusSearch();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen, lines.length, query, clearCart, focusSearch]);

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitSearch();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (query) setHi((h) => Math.min(h + 1, results.length - 1));
      else setSelected((s) => Math.min(s + 1, lines.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (query) setHi((h) => Math.max(h - 1, 0));
      else setSelected((s) => Math.max(s - 1, 0));
    } else if (!query && (e.key === "+" || e.key === "-")) {
      e.preventDefault();
      step(selected, e.key === "+" ? 1 : -1);
    } else if (!query && e.key === "Delete") {
      e.preventDefault();
      removeLine(selected);
    }
  };

  /** What the till prints for a sale that went to the outbox: its own estimate, no server snapshot. */
  const offlineSale = (input: SaleInput, payments: PaymentInput[]): Sale => {
    const seller = sellerNow(store!, business);
    const paid = payments.reduce((s, p) => s + p.amount, 0);
    return {
      id: input.id,
      storeId: store!.id,
      number: 0,
      receiptNo: `OFFLINE-${input.id.slice(0, 8).toUpperCase()}`,
      status: "completed",
      occurredAt: input.occurredAt!,
      createdAt: input.occurredAt!,
      cashierId: me.user.id,
      cashierName: me.user.name || me.user.email,
      customerId: customer?.id ?? null,
      customerName: customer?.name ?? "",
      customerPhone: customer?.phone ?? "",
      customerTaxId: customer?.taxId ?? "",
      placeOfSupply: customer?.region || seller.region,
      interRegion: false,
      seller,
      note: "",
      lines: lines.map((l, i) => {
        const e = estimate.lines[i];
        const rate = l.item.taxRateId ? rates?.find((r) => r.id === l.item.taxRateId) : undefined;
        return {
          id: l.key,
          productId: l.item.id,
          name: l.item.name,
          sku: l.item.sku,
          barcode: l.item.barcode,
          unit: l.item.unit,
          attributes: l.item.attributes ?? {},
          quantity: baseQty(l),
          unitPrice: l.item.storePrice,
          pack: l.pack && l.pack.packSize > 1 ? { label: l.pack.label, size: l.pack.packSize, count: l.quantity, price: unitPriceOf(l) } : null,
          mrp: l.item.mrp,
          gross: e.gross,
          promoDiscount: 0,
          promotions: [],
          discount: l.discount,
          billDiscount: e.discount - l.discount,
          taxRateBps: rateBpsOf(l.item, rates),
          taxRateId: l.item.taxRateId,
          taxRateName: rate?.name ?? "",
          taxCode: l.item.taxCode ?? "",
          taxable: e.total - e.tax,
          tax: e.tax,
          components: [],
          total: e.total,
          refundedQuantity: 0,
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
      paid,
      change: Math.max(0, paid - estimate.total),
      payments: payments.map((p) => ({ method: p.method, amount: p.amount, reference: p.reference ?? "", voucherCode: p.voucherCode ?? "", intentId: p.intentId ?? "" })),
      couponCodes: coupons,
      approvedBy: null,
      exchangeOf: null,
      pointsEarned: 0,
      einvoice: null,
      refunded: 0,
      refunds: [],
    };
  };

  const completeSale = async (payments: PaymentInput[]): Promise<string | null> => {
    if (!sid || !store) return "No store selected";
    const input: SaleInput = {
      id: saleId.current,
      lines: lines.map(lineInput),
      payments,
      occurredAt: new Date().toISOString(),
      customerId: customer?.id,
      billDiscount: bill ?? undefined,
      couponCodes: coupons.length ? coupons : undefined,
      heldBillId: cart.heldBillId ?? undefined,
    };
    let pin: string | undefined;
    let result: { sale: Sale; pending: boolean };
    try {
      const sale = await approve((p) => {
        pin = p;
        return api.retail.createSale(sid, p ? { ...input, approvalPin: p } : input);
      }, "This bill's discount");
      result = { sale, pending: false };
    } catch (e) {
      if (isApprovalCancelled(e)) return "Manager approval cancelled.";
      if (!isRetryable(e)) return saleError(e);
      // Server unreachable: keep the sale in the outbox (idempotent id) and give the customer a receipt.
      const queued = { ...input, approvalPin: pin };
      const preview = offlineSale(queued, payments);
      outbox.enqueue(sid, queued, errorMessage(e), preview);
      result = { sale: preview, pending: true };
    }
    catalog.applySold(lines.map((l) => ({ productId: l.item.id, quantity: baseQty(l) })));
    if (customer) {
      void qc.invalidateQueries({ queryKey: ["customer", bid, customer.id] });
      void qc.invalidateQueries({ queryKey: ["customer-points", bid, customer.id] });
    }
    resetCart();
    setPaying(false);
    setDone(result);
    const cash = tookCash(result.sale);
    const fail = (e: unknown) => setFlash({ kind: "error", text: errorMessage(e) });
    if (autoPrint) printInvoice(result.sale, docExtras(result), { cash }).catch(fail);
    else if (cash && deviceConfig().drawer) openDrawer().catch(fail);
    return null;
  };

  const docExtras = (d: { pending: boolean }) => ({
    pending: d.pending,
    timezone: store?.timezone,
    storePhone: store?.phone,
    footer: business?.receiptFooter,
  });
  const docHtml = (d: { sale: Sale; pending: boolean }) => invoiceHtml(d.sale, docExtras(d));

  const recall = async (h: HeldBill) => {
    if (!sid) return;
    if (lines.length && !confirm("Replace the bill on the till with the held one?")) return;
    try {
      const got = await api.retail.recallBill(sid, h.id);
      const c = toCart(got.cart);
      // Prices and stock as they are now.
      const byId = new Map(catalog.items.map((i) => [i.id, i]));
      setCart({ ...c, lines: c.lines.map((l) => ({ ...l, item: byId.get(l.item.id) ?? l.item })), heldBillId: got.id });
      saleId.current = uuid();
      setRecalling(false);
      setFlash({ kind: "ok", text: `Recalled ${got.label || "held bill"}` });
    } catch (e) {
      setFlash({ kind: "error", text: e instanceof ApiError && e.status === 404 ? "Another till already recalled that bill." : errorMessage(e) });
      void qc.invalidateQueries({ queryKey: ["held-bills", sid] });
    }
  };

  if (!store) return <div className="empty">No store yet. An owner can add one in Settings → Stores.</div>;

  return (
    <div
      className="register"
      onMouseUp={(e) => {
        const t = e.target as HTMLElement;
        if (!modalOpen && !t.closest("input, select, textarea, button")) focusSearch();
      }}
    >
      <section className="register-left">
        <div className="scan-bar">
          <input
            ref={searchRef}
            className="scan-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKey}
            placeholder="Scan barcode or search products  (F2)   ·   qty*code for multiples"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            aria-label="Scan or search"
          />
          <span
            className={`sync-dot ${catalog.error ? "bad" : catalog.loading ? "busy" : "ok"}`}
            title={
              catalog.error
                ? `Catalog sync failed: ${catalog.error}`
                : catalog.syncedAt
                  ? `Catalog synced ${new Date(catalog.syncedAt).toLocaleTimeString()}`
                  : "Syncing catalog…"
            }
          />
          <span className="muted small">{catalog.items.length} items</span>
        </div>
        {flash && <div className={`flash ${flash.kind}`}>{flash.text}</div>}
        {query && (
          <ul className="results" role="listbox">
            {results.length === 0 && <li className="muted">No matches. Press Enter to look up the code.</li>}
            {results.map((r, i) => (
              <li
                key={r.id}
                role="option"
                aria-selected={i === hi}
                className={i === hi ? "hi" : ""}
                onMouseEnter={() => setHi(i)}
                onClick={() => pick(r)}
              >
                <span className="r-name">
                  {r.name}
                  {isParent(r) && <span className="badge">variants</span>}
                </span>
                <span className="muted small">{r.barcode || r.sku}</span>
                {isParent(r) ? (
                  <span />
                ) : (
                  <span className={`small ${r.stock <= 0 ? "error-text" : "muted"}`}>Stock {qty(r.stock, r.unit)}</span>
                )}
                <span className="num">
                  {money(r.storePrice, currency)}
                  {r.unit !== "each" && <span className="muted small">/{r.unit}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="cart">
          {lines.length === 0 ? (
            <div className="cart-empty">
              <div className="big-icon">🛒</div>
              <p>Scan an item to start a sale.</p>
              <p className="muted small">
                F2 search · F4 customer · F8 hold/recall · F9 pay · Esc clear · ↑/↓ select line · +/− quantity · Del remove
              </p>
            </div>
          ) : (
            <table className="cart-table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="num">Price</th>
                  <th className="c">Qty</th>
                  <th className="num">Discount</th>
                  <th className="num">Total</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <CartRow
                    key={l.key}
                    line={l}
                    total={quote ? quote.lines[i].total : estimate.lines[i].total}
                    promotions={quote?.lines[i].promotions ?? []}
                    currency={currency}
                    selected={i === selected}
                    onSelect={() => setSelected(i)}
                    onStep={(d) => step(i, d)}
                    onQty={(q) => (q > 0 ? updateLine(i, { quantity: q }) : removeLine(i))}
                    onDiscount={(d) => updateLine(i, { discount: d })}
                    onRemove={() => removeLine(i)}
                    onDone={focusSearch}
                  />
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <aside className="register-right">
        <div className="row">
          {customer ? (
            <span className="chip">
              {customer.name}
              {left > 0 && <span className="muted small"> · credit {money(left, currency)}</span>}
              <button className="chip-x" aria-label="Remove customer" onClick={() => setCart((c) => ({ ...c, customer: null }))}>
                ×
              </button>
            </span>
          ) : (
            <button className="small" onClick={() => setPicking(true)}>
              + Customer <kbd>F4</kbd>
            </button>
          )}
          <div className="spacer" />
          <button className="small" disabled={!lines.length} onClick={() => setHolding(true)}>
            Hold
          </button>
          <button className="small" onClick={() => setRecalling(true)}>
            Recall
          </button>
        </div>
        {cart.heldBillId && <div className="muted small">Recalled from hold</div>}
        <BillDiscountField bill={bill} currency={currency} onChange={(b) => setCart((c) => ({ ...c, bill: b }))} />
        <CouponField coupons={coupons} onChange={(cs) => setCart((c) => ({ ...c, coupons: cs }))} />
        <dl className="totals big">
          <dt>Items</dt>
          <dd>{qty(items)}</dd>
          <dt>Subtotal</dt>
          <dd>{money(totals.subtotal, currency)}</dd>
          {quote && quote.promoDiscount > 0 && (
            <>
              <dt>Offers</dt>
              <dd>−{money(quote.promoDiscount, currency)}</dd>
            </>
          )}
          <dt>Discount</dt>
          <dd>−{money(totals.discount - (quote?.promoDiscount ?? 0), currency)}</dd>
          {quote?.taxSummary.map((t) => (
            <TaxRow key={`${t.name}${t.rateBps}`} label={`${t.name} ${pct(t.rateBps)}`} value={money(t.amount, currency)} />
          ))}
          <dt>Tax{pricesIncludeTax ? " (incl.)" : ""}</dt>
          <dd>{money(totals.tax, currency)}</dd>
          {totals.roundOff !== 0 && (
            <>
              <dt>Round off</dt>
              <dd>
                {totals.roundOff > 0 ? "+" : "−"}
                {money(Math.abs(totals.roundOff), currency)}
              </dd>
            </>
          )}
        </dl>
        <div className="grand-total">
          <span>Total</span>
          <strong>{money(totals.total, currency)}</strong>
        </div>
        {current?.error && <div className="banner error">{current.error}</div>}
        {needsPin && lines.length > 0 && <div className="banner warn-text">These discounts need a manager's PIN at payment.</div>}
        <p className="muted small">{quote ? "Priced by the server: offers, tax and round-off included." : "Estimate (offline) — the server confirms the final amount."}</p>
        <button className="pay-btn" disabled={!lines.length} onClick={() => setPaying(true)}>
          Pay <kbd>F9</kbd>
        </button>
        <div className="pad">
          <button className="pad-btn" disabled={!lines.length} onClick={() => step(selected, 1)}>
            + Qty
          </button>
          <button className="pad-btn" disabled={!lines.length} onClick={() => step(selected, -1)}>
            − Qty
          </button>
          <button className="pad-btn" disabled={!lines.length} onClick={() => removeLine(selected)}>
            Remove line
          </button>
          {scaleOn && (
            <button className="pad-btn" disabled={!canReweigh} onClick={() => setReweigh(selected)} title="Take the scale's weight as this line's quantity">
              Weigh line
            </button>
          )}
          <button className="pad-btn danger" disabled={!lines.length && !customer} onClick={clearCart}>
            Clear <kbd>Esc</kbd>
          </button>
        </div>
        <label className="check small">
          <input
            type="checkbox"
            checked={autoPrint}
            onChange={(e) => {
              setAutoPrint(e.target.checked);
              writeJSON(AUTO_PRINT_KEY, e.target.checked);
            }}
          />
          Print receipt automatically
        </label>
      </aside>

      {weigh && (
        <WeighModal
          item={weigh}
          currency={currency}
          onClose={() => setWeigh(null)}
          onConfirm={(q) => {
            addLine(newLine({ item: weigh, pack: null }, q));
            setWeigh(null);
          }}
        />
      )}
      {reweigh != null && lines[reweigh] && (
        <WeighModal
          item={lines[reweigh].item}
          currency={currency}
          onClose={() => setReweigh(null)}
          onConfirm={(q) => {
            updateLine(reweigh, { quantity: q });
            setReweigh(null);
          }}
        />
      )}
      {variantOf && sid && (
        <VariantPicker
          sid={sid}
          parent={variantOf.item}
          items={catalog.items}
          currency={currency}
          onClose={() => setVariantOf(null)}
          onPick={(v) => {
            const q = variantOf.quantity;
            setVariantOf(null);
            pick(v, q);
          }}
        />
      )}
      {picking && (
        <CustomerPicker
          onClose={() => setPicking(false)}
          onPick={(c) => {
            setCart((x) => ({ ...x, customer: c }));
            setPicking(false);
          }}
        />
      )}
      {holding && sid && (
        <HoldModal
          sid={sid}
          cart={cart}
          total={totals.total}
          onClose={() => setHolding(false)}
          onHeld={() => {
            setHolding(false);
            resetCart();
            setFlash({ kind: "ok", text: "Bill on hold. Recall it from any till of this store." });
          }}
        />
      )}
      {recalling && sid && <RecallModal sid={sid} currency={currency} timezone={store.timezone} onClose={() => setRecalling(false)} onRecall={recall} />}
      {paying && (
        <PayModal
          total={totals.total}
          currency={currency}
          account={liveCustomer && left >= totals.total ? { name: liveCustomer.name, creditLeft: left } : null}
          customer={liveCustomer}
          refId={saleId.current}
          onQrClosed={() => setDisplayTick((t) => t + 1)}
          onClose={() => setPaying(false)}
          onComplete={completeSale}
        />
      )}
      {done && (
        <Modal
          title={done.pending ? "Sale saved offline" : "Sale complete"}
          onClose={() => setDone(null)}
          footer={
            <>
              <PrintDocButton print={() => printInvoice(done.sale, docExtras(done))} />
              {!done.pending && <SendBillButton sid={store.id} sale={done.sale} />}
              <button className="primary lg" onClick={() => setDone(null)} autoFocus>
                New sale (Enter)
              </button>
            </>
          }
        >
          {done.sale.change > 0 && (
            <div className="change-due">
              Change due <strong>{money(done.sale.change, currency)}</strong>
            </div>
          )}
          <DocPreview html={docHtml(done)} title={done.sale.receiptNo} />
        </Modal>
      )}
    </div>
  );
}

function TaxRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="muted small">{label}</dt>
      <dd className="muted small">{value}</dd>
    </>
  );
}

/** Discount off the whole bill: an amount or a percent. */
function BillDiscountField({
  bill,
  currency,
  onChange,
}: {
  bill: BillDiscount | null;
  currency: string;
  onChange: (b: BillDiscount | null) => void;
}) {
  const [mode, setMode] = useState<"amount" | "percent">(bill?.percentBps ? "percent" : "amount");
  const shown = (b: BillDiscount | null) =>
    b?.percentBps ? String(b.percentBps / 100) : b?.amount ? toMoneyInput(b.amount, currency) : "";
  const [text, setText] = useState(shown(bill));
  useEffect(() => setText(shown(bill)), [bill]); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = (m = mode, t = text) => {
    if (!t.trim()) return onChange(null);
    if (m === "percent") {
      const bps = Math.round(Number(t) * 100);
      if (!Number.isFinite(bps) || bps <= 0 || bps > 10000) return setText(shown(bill));
      onChange({ percentBps: bps });
    } else {
      const a = parseMoney(t, currency);
      if (!Number.isFinite(a) || a <= 0) return setText(shown(bill));
      onChange({ amount: a });
    }
  };
  return (
    <div className="row">
      <span className="small">Bill discount</span>
      <div className="seg">
        {(["amount", "percent"] as const).map((m) => (
          <button
            key={m}
            className={`small${m === mode ? " active" : ""}`}
            onClick={() => {
              setMode(m);
              if (text.trim()) commit(m);
            }}
          >
            {m === "amount" ? currency : "%"}
          </button>
        ))}
      </div>
      <input
        className="disc-input"
        inputMode="decimal"
        placeholder="0"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => commit()}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        aria-label="Bill discount"
      />
    </div>
  );
}

function CouponField({ coupons, onChange }: { coupons: string[]; onChange: (c: string[]) => void }) {
  const [text, setText] = useState("");
  const add = () => {
    const c = text.trim();
    if (c && !coupons.some((x) => x.toLowerCase() === c.toLowerCase())) onChange([...coupons, c]);
    setText("");
  };
  return (
    <div className="chips">
      {coupons.map((c) => (
        <span key={c} className="chip">
          {c}
          <button className="chip-x" aria-label={`Remove coupon ${c}`} onClick={() => onChange(coupons.filter((x) => x !== c))}>
            ×
          </button>
        </span>
      ))}
      <input
        className="disc-input"
        placeholder="Coupon code"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && add()}
        aria-label="Coupon code"
      />
      <button className="chip-add" disabled={!text.trim()} onClick={add}>
        Apply
      </button>
    </div>
  );
}

function HoldModal({
  sid,
  cart,
  total,
  onClose,
  onHeld,
}: {
  sid: string;
  cart: CartState;
  total: number;
  onClose: () => void;
  onHeld: () => void;
}) {
  const [label, setLabel] = useState(cart.customer?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const hold = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.retail.holdBill(sid, { label: label.trim() || undefined, cart: { ...cart, heldBillId: null }, total });
      onHeld();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Hold bill"
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy} onClick={() => void hold()}>
            {busy ? "Holding…" : "Hold"}
          </button>
        </>
      }
    >
      <label className="field">
        <span>Label (customer name, trolley no.)</span>
        <input autoFocus value={label} onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void hold()} />
      </label>
      <p className="muted small">Held bills are kept on the server: any till of this store can recall it.</p>
      <ErrorBanner error={error} />
    </Modal>
  );
}

function RecallModal({
  sid,
  currency,
  timezone,
  onClose,
  onRecall,
}: {
  sid: string;
  currency: string;
  timezone: string;
  onClose: () => void;
  onRecall: (h: HeldBill) => Promise<void>;
}) {
  const held = useQuery({ queryKey: ["held-bills", sid], queryFn: () => api.retail.heldBills(sid) });
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <Modal title="Held bills" onClose={onClose} wide>
      <ErrorBanner error={held.error} />
      {held.isLoading && <p className="muted">Loading…</p>}
      <table className="table compact">
        <tbody>
          {held.data?.map((h) => (
            <tr key={h.id}>
              <td className="strong">{h.label || "Bill"}</td>
              <td className="muted">{dateTime(h.createdAt, timezone)}</td>
              <td className="muted">{h.heldByName}</td>
              <td className="num strong">{money(h.total, currency)}</td>
              <td>
                <button
                  className="small primary"
                  disabled={!!busy}
                  onClick={async () => {
                    setBusy(h.id);
                    await onRecall(h);
                    setBusy(null);
                  }}
                >
                  {busy === h.id ? "Recalling…" : "Recall"}
                </button>
              </td>
            </tr>
          ))}
          {held.data?.length === 0 && (
            <tr>
              <td className="empty">No bills on hold.</td>
            </tr>
          )}
        </tbody>
      </table>
    </Modal>
  );
}

function CartRow({
  line,
  total,
  promotions,
  currency,
  selected,
  onSelect,
  onStep,
  onQty,
  onDiscount,
  onRemove,
  onDone,
}: {
  line: CartLine;
  total: number;
  promotions: { id: string; name: string; amount: number }[];
  currency: string;
  selected: boolean;
  onSelect: () => void;
  onStep: (d: 1 | -1) => void;
  onQty: (q: number) => void;
  onDiscount: (d: number) => void;
  onRemove: () => void;
  onDone: () => void;
}) {
  const frac = isFractionalUnit(line.item.unit) && !line.pack;
  const fixed = !!line.scanCode;
  const [qtyText, setQtyText] = useState(String(line.quantity));
  const [discText, setDiscText] = useState(line.discount ? toMoneyInput(line.discount, currency) : "");
  useEffect(() => setQtyText(String(line.quantity)), [line.quantity]);
  useEffect(() => setDiscText(line.discount ? toMoneyInput(line.discount, currency) : ""), [line.discount, currency]);
  const ref = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const commitQty = () => {
    const q = roundQty(Number(qtyText));
    if (!Number.isFinite(q) || q < 0 || (!frac && !Number.isInteger(q))) setQtyText(String(line.quantity));
    else if (q !== line.quantity) onQty(q);
  };
  const commitDisc = () => {
    const d = discText.trim() ? parseMoney(discText, currency) : 0;
    if (!Number.isFinite(d) || d < 0 || d > grossOf(line)) setDiscText(line.discount ? toMoneyInput(line.discount, currency) : "");
    else if (d !== line.discount) onDiscount(d);
  };
  const enterToCommit = (commit: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      commit();
      onDone();
    }
  };
  const variant = variantLabel(line.item.attributes);
  const packed = line.pack && line.pack.packSize > 1;

  return (
    <tr ref={ref} className={selected ? "selected" : ""} onClick={onSelect}>
      <td>
        <div className="line-name">
          {line.item.name}
          {variant && !line.item.name.includes(variant) && <span className="muted"> ({variant})</span>}
          {packed && <span className="badge">{line.pack!.label || `pack of ${line.pack!.packSize}`}</span>}
          {fixed && <span className="badge">scale label</span>}
          {aboveMrp(line.item) && (
            <span className="badge warn" title={`MRP ${money(line.item.mrp!, currency)}`}>
              above MRP
            </span>
          )}
        </div>
        <div className="muted small">{line.item.barcode || line.item.sku}</div>
        {promotions.map((p) => (
          <div key={p.id} className="ok-text small">
            {p.name} −{money(p.amount, currency)}
          </div>
        ))}
      </td>
      <td className="num">
        {money(unitPriceOf(line), currency)}
        {packed ? <span className="muted small">/pack</span> : line.item.unit !== "each" && <span className="muted small">/{line.item.unit}</span>}
      </td>
      <td className="c">
        {fixed ? (
          <span>{qty(line.quantity, line.item.unit)}</span>
        ) : (
          <div className="qty-ctl">
            <button className="qty-btn" onClick={() => onStep(-1)} aria-label="Decrease">
              −
            </button>
            <input
              className="qty-input"
              inputMode="decimal"
              value={qtyText}
              onChange={(e) => setQtyText(e.target.value)}
              onBlur={commitQty}
              onKeyDown={enterToCommit(commitQty)}
              onFocus={(e) => e.target.select()}
              aria-label="Quantity"
            />
            <button className="qty-btn" onClick={() => onStep(1)} aria-label="Increase">
              +
            </button>
          </div>
        )}
        {frac && !fixed && <div className="muted small">{line.item.unit}</div>}
      </td>
      <td className="num">
        <input
          className="disc-input"
          inputMode="decimal"
          placeholder="0"
          value={discText}
          onChange={(e) => setDiscText(e.target.value)}
          onBlur={commitDisc}
          onKeyDown={enterToCommit(commitDisc)}
          onFocus={(e) => e.target.select()}
          aria-label="Line discount"
        />
      </td>
      <td className="num strong">{money(total, currency)}</td>
      <td>
        <button className="icon-btn" onClick={onRemove} aria-label="Remove line">
          ×
        </button>
      </td>
    </tr>
  );
}

export function WeighModal({
  item,
  currency,
  onClose,
  onConfirm,
}: {
  item: CatalogItem;
  currency: string;
  onClose: () => void;
  onConfirm: (q: number) => void;
}) {
  const [text, setText] = useState("");
  const [w, setW] = useState<Weight | null>(null);
  const [scaleErr, setScaleErr] = useState<string | null>(null);
  const useScale = isWeighed(item.unit) && deviceConfig().scale.enabled && scaleSupported();
  useEffect(() => {
    if (!useScale) return;
    let stop: (() => Promise<void>) | null = null;
    let gone = false;
    watchScale(deviceConfig().scale.baudRate, setW).then(
      (s) => (gone ? void s() : (stop = s)),
      (e) => setScaleErr(errorMessage(e)),
    );
    return () => {
      gone = true;
      void stop?.();
    };
  }, [useScale]);
  // The scale reads grams; the item is sold by kg or g.
  const scaleQty = w && w.grams > 0 ? roundQty(item.unit === "g" ? w.grams : w.grams / 1000) : null;
  const typed = roundQty(Number(text));
  // Nothing typed: the live weight (once it settles) is the quantity.
  const q = text.trim() ? typed : w?.stable && scaleQty ? scaleQty : NaN;
  const ok = Number.isFinite(q) && q > 0;
  return (
    <Modal
      title={`${item.name} — enter ${item.unit}`}
      onClose={onClose}
      footer={
        <button className="primary lg" disabled={!ok} onClick={() => onConfirm(q)}>
          Add
        </button>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onConfirm(q);
        }}
      >
        <label className="field">
          <span>
            Quantity ({item.unit}) · {money(item.storePrice, currency)}/{item.unit}
          </span>
          <input className="xl-input" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} autoFocus />
        </label>
        {useScale && (
          <div className="row">
            <span className="strong">
              Scale: {scaleQty != null ? qty(scaleQty, item.unit) : "—"}
              {w && !w.stable && <span className="muted small"> (settling)</span>}
            </span>
            <button type="button" disabled={scaleQty == null} onClick={() => setText(String(scaleQty))}>
              Use weight
            </button>
          </div>
        )}
        {scaleErr && <p className="error-text small">Scale: {scaleErr}</p>}
        {useScale && !text.trim() && <p className="muted small">Leave the quantity empty to take the weight once the scale settles.</p>}
        {ok && <p className="muted">= {money(Math.round(item.storePrice * q), currency)}</p>}
      </form>
    </Modal>
  );
}

/** Sold by weight: the scale's reading can be the quantity. */
const isWeighed = (u: CatalogItem["unit"]) => u === "kg" || u === "g";
