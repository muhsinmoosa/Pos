import { estimateLine, parseMoney, toMoneyInput, type CatalogItem, type PaymentInput, type SaleInput } from "@pos/api-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { PrintButton, ReceiptView } from "../../components/Receipt";
import { searchCatalog, useCatalog } from "./catalog";
import { outbox } from "./outbox";
import { api, errorMessage, isRetryable, uuid } from "../../lib/api";
import { isFractionalUnit, money, qty, roundQty } from "../../lib/format";
import { printReceipt, receiptFromSale, type ReceiptData } from "../../lib/receipt";
import { useSession } from "../../lib/session";
import { readJSON, writeJSON } from "../../lib/storage";
import { PayModal } from "./PayModal";

export interface CartLine {
  key: string;
  item: CatalogItem;
  quantity: number;
  /** Line discount, minor units. */
  discount: number;
}

const cartKey = (sid: string) => `pos.cart.${sid}`;
const AUTO_PRINT_KEY = "pos.autoPrint";

export function RegisterPage() {
  const { store, business, currency, pricesIncludeTax, me } = useSession();
  const sid = store?.id ?? null;
  const catalog = useCatalog(sid);

  const [lines, setLines] = useState<CartLine[]>(() => (sid ? readJSON<CartLine[]>(cartKey(sid), []) : []));
  const [selected, setSelected] = useState(0);
  const [query, setQuery] = useState("");
  const [hi, setHi] = useState(0);
  const [flash, setFlash] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [weighItem, setWeighItem] = useState<CatalogItem | null>(null);
  const [paying, setPaying] = useState(false);
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  const [autoPrint, setAutoPrint] = useState(() => readJSON<boolean>(AUTO_PRINT_KEY, false));
  const searchRef = useRef<HTMLInputElement>(null);
  const modalOpen = paying || !!receipt || !!weighItem;

  // Cart survives restarts (per store).
  useEffect(() => {
    setLines(sid ? readJSON<CartLine[]>(cartKey(sid), []) : []);
  }, [sid]);
  useEffect(() => {
    if (sid) writeJSON(cartKey(sid), lines.length ? lines : undefined);
  }, [sid, lines]);

  const focusSearch = useCallback(() => {
    requestAnimationFrame(() => searchRef.current?.focus());
  }, []);
  useEffect(() => {
    if (!modalOpen) focusSearch();
  }, [modalOpen, focusSearch]);

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 2500);
    return () => clearTimeout(t);
  }, [flash]);

  const results = useMemo(() => searchCatalog(catalog.items, query), [catalog.items, query]);
  useEffect(() => setHi(0), [query]);

  const estimates = useMemo(
    () => lines.map((l) => estimateLine(l.item.storePrice, l.quantity, l.discount, l.item.taxRateBps, pricesIncludeTax)),
    [lines, pricesIncludeTax],
  );
  const totals = useMemo(() => {
    const t = { subtotal: 0, discount: 0, tax: 0, total: 0, items: 0 };
    lines.forEach((l, i) => {
      t.subtotal += estimates[i].gross;
      t.discount += l.discount;
      t.tax += estimates[i].tax;
      t.total += estimates[i].total;
      t.items += l.item.unit === "each" ? l.quantity : 1;
    });
    return t;
  }, [lines, estimates]);

  const addItem = useCallback(
    (item: CatalogItem, quantity = 1) => {
      setLines((cur) => {
        const idx = cur.findIndex((l) => l.item.id === item.id && !isFractionalUnit(item.unit));
        if (idx >= 0) {
          const next = [...cur];
          next[idx] = { ...next[idx], quantity: roundQty(next[idx].quantity + quantity) };
          setSelected(idx);
          return next;
        }
        setSelected(cur.length);
        return [...cur, { key: uuid(), item, quantity: roundQty(quantity), discount: 0 }];
      });
      setFlash({ kind: "ok", text: `${item.name} — ${money(item.storePrice, currency)}` });
    },
    [currency],
  );

  /** Adds an item, asking for the weight of loose (kg/l) items unless a quantity was typed (e.g. "1.25*code"). */
  const pick = useCallback(
    (item: CatalogItem, quantity?: number) => {
      setQuery("");
      if (quantity == null && isFractionalUnit(item.unit)) setWeighItem(item);
      else addItem(item, quantity ?? 1);
    },
    [addItem],
  );

  const submitSearch = async () => {
    const raw = query.trim();
    if (!raw) return;
    const m = raw.match(/^(\d+(?:\.\d{1,3})?)\s*\*\s*(.+)$/);
    const mult = m ? Number(m[1]) : undefined;
    const code = (m ? m[2] : raw).trim();
    const exact = catalog.byBarcode.get(code) ?? catalog.bySku.get(code.toLowerCase());
    if (exact) return pick(exact, mult);
    const list = m ? searchCatalog(catalog.items, code) : results;
    if (list.length && (list.length === 1 || !m)) return pick(list[Math.min(hi, list.length - 1)], mult);
    // Not in the local cache: ask the server (new product since the last sync).
    if (sid && /^\S+$/.test(code)) {
      try {
        const page = await api.retail.catalog(sid, { barcode: code, limit: 1 });
        if (page.items[0]) return pick(page.items[0], mult);
      } catch {
        /* offline: fall through */
      }
    }
    setFlash({ kind: "error", text: `No product for “${code}”` });
    setQuery("");
  };

  const updateLine = (i: number, patch: Partial<CartLine>) =>
    setLines((cur) => cur.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const removeLine = (i: number) => {
    setLines((cur) => cur.filter((_, j) => j !== i));
    setSelected((s) => Math.max(0, Math.min(s, lines.length - 2)));
  };
  const step = (i: number, dir: 1 | -1) => {
    const l = lines[i];
    if (!l) return;
    const inc = isFractionalUnit(l.item.unit) ? 0.1 : 1;
    const q = roundQty(l.quantity + dir * inc);
    if (q <= 0) removeLine(i);
    else updateLine(i, { quantity: q });
  };

  const clearCart = useCallback(() => {
    if (!lines.length) return;
    if (lines.length > 1 && !confirm("Clear the whole cart?")) return;
    setLines([]);
    setSelected(0);
  }, [lines.length]);

  // Global shortcuts: F2 search, F9 pay, Esc clear.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modalOpen) return;
      if (e.key === "F2") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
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

  const completeSale = async (payments: PaymentInput[]): Promise<string | null> => {
    if (!sid || !store) return "No store selected";
    const input: SaleInput = {
      id: uuid(),
      lines: lines.map((l) => ({ productId: l.item.id, quantity: l.quantity, discount: l.discount || undefined })),
      payments,
      occurredAt: new Date().toISOString(),
    };
    let r: ReceiptData;
    try {
      const sale = await api.retail.createSale(sid, input);
      r = receiptFromSale(sale, store, business);
    } catch (e) {
      if (!isRetryable(e)) return errorMessage(e);
      // Server unreachable: keep the sale in the outbox (idempotent id) and give the customer a receipt.
      outbox.enqueue(sid, input, errorMessage(e));
      const paid = payments.reduce((s, p) => s + p.amount, 0);
      r = {
        storeName: store.name,
        storeAddress: store.address,
        storePhone: store.phone,
        businessName: business?.name ?? "",
        receiptNo: `OFFLINE-${input.id.slice(0, 8).toUpperCase()}`,
        occurredAt: input.occurredAt!,
        timezone: store.timezone,
        cashierName: me.user.name || me.user.email,
        currency,
        lines: lines.map((l, i) => ({
          name: l.item.name,
          quantity: l.quantity,
          unit: l.item.unit,
          unitPrice: l.item.storePrice,
          discount: l.discount,
          tax: estimates[i].tax,
          total: estimates[i].total,
        })),
        subtotal: totals.subtotal,
        discount: totals.discount,
        tax: totals.tax,
        total: totals.total,
        paid,
        change: Math.max(0, paid - totals.total),
        payments,
        footer: business?.receiptFooter ?? "",
        pricesIncludeTax,
        pending: true,
      };
    }
    catalog.applySold(input.lines);
    setLines([]);
    setSelected(0);
    setPaying(false);
    setReceipt(r);
    if (autoPrint) printReceipt(r).catch((e) => setFlash({ kind: "error", text: errorMessage(e) }));
    return null;
  };

  if (!store) return <div className="empty">No store yet. An owner can add one in Settings → Stores.</div>;

  return (
    <div className="register" onMouseUp={(e) => {
      const t = e.target as HTMLElement;
      if (!modalOpen && !t.closest("input, select, textarea, button")) focusSearch();
    }}>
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
          <span className={`sync-dot ${catalog.error ? "bad" : catalog.loading ? "busy" : "ok"}`} title={
            catalog.error ? `Catalog sync failed: ${catalog.error}` : catalog.syncedAt ? `Catalog synced ${new Date(catalog.syncedAt).toLocaleTimeString()}` : "Syncing catalog…"
          } />
          <span className="muted small">{catalog.items.length} items</span>
        </div>
        {flash && <div className={`flash ${flash.kind}`}>{flash.text}</div>}
        {query && (
          <ul className="results" role="listbox">
            {results.length === 0 && <li className="muted">No matches. Press Enter to look up the barcode.</li>}
            {results.map((r, i) => (
              <li
                key={r.id}
                role="option"
                aria-selected={i === hi}
                className={i === hi ? "hi" : ""}
                onMouseEnter={() => setHi(i)}
                onClick={() => pick(r)}
              >
                <span className="r-name">{r.name}</span>
                <span className="muted small">{r.barcode || r.sku}</span>
                <span className={`small ${r.stock <= 0 ? "error-text" : "muted"}`}>Stock {qty(r.stock, r.unit)}</span>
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
              <p className="muted small">F2 search · F9 pay · Esc clear · ↑/↓ select line · +/− quantity · Del remove</p>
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
                    total={estimates[i].total}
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
        <dl className="totals big">
          <dt>Items</dt>
          <dd>{qty(totals.items)}</dd>
          <dt>Subtotal</dt>
          <dd>{money(totals.subtotal, currency)}</dd>
          <dt>Discount</dt>
          <dd>−{money(totals.discount, currency)}</dd>
          <dt>Tax{pricesIncludeTax ? " (incl.)" : ""}</dt>
          <dd>{money(totals.tax, currency)}</dd>
        </dl>
        <div className="grand-total">
          <span>Total</span>
          <strong>{money(totals.total, currency)}</strong>
        </div>
        <p className="muted small">Estimate — the server confirms the final amount.</p>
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
          <button className="pad-btn danger" disabled={!lines.length} onClick={clearCart}>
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

      {weighItem && (
        <WeighModal
          item={weighItem}
          currency={currency}
          onClose={() => setWeighItem(null)}
          onConfirm={(q) => {
            addItem(weighItem, q);
            setWeighItem(null);
          }}
        />
      )}
      {paying && (
        <PayModal total={totals.total} currency={currency} onClose={() => setPaying(false)} onComplete={completeSale} />
      )}
      {receipt && (
        <Modal
          title={receipt.pending ? "Sale saved offline" : "Sale complete"}
          onClose={() => setReceipt(null)}
          footer={
            <>
              <PrintButton r={receipt} />
              <button className="primary lg" onClick={() => setReceipt(null)} autoFocus>
                New sale (Enter)
              </button>
            </>
          }
        >
          {receipt.change > 0 && (
            <div className="change-due">
              Change due <strong>{money(receipt.change, receipt.currency)}</strong>
            </div>
          )}
          <ReceiptView r={receipt} />
        </Modal>
      )}
    </div>
  );
}

function CartRow({
  line,
  total,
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
  currency: string;
  selected: boolean;
  onSelect: () => void;
  onStep: (d: 1 | -1) => void;
  onQty: (q: number) => void;
  onDiscount: (d: number) => void;
  onRemove: () => void;
  onDone: () => void;
}) {
  const frac = isFractionalUnit(line.item.unit);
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
    const gross = Math.round(line.item.storePrice * line.quantity);
    if (!Number.isFinite(d) || d < 0 || d > gross) setDiscText(line.discount ? toMoneyInput(line.discount, currency) : "");
    else if (d !== line.discount) onDiscount(d);
  };
  const enterToCommit = (commit: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      commit();
      onDone();
    }
  };

  return (
    <tr ref={ref} className={selected ? "selected" : ""} onClick={onSelect}>
      <td>
        <div className="line-name">{line.item.name}</div>
        <div className="muted small">{line.item.barcode || line.item.sku}</div>
      </td>
      <td className="num">
        {money(line.item.storePrice, currency)}
        {line.item.unit !== "each" && <span className="muted small">/{line.item.unit}</span>}
      </td>
      <td className="c">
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
        {frac && <div className="muted small">{line.item.unit}</div>}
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

function WeighModal({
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
  const q = roundQty(Number(text));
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
        {ok && <p className="muted">= {money(Math.round(item.storePrice * q), currency)}</p>}
      </form>
    </Modal>
  );
}
