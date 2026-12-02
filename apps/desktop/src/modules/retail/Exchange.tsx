import { ApiError, type CatalogItem, type Exchange, type PaymentInput, type Sale } from "@pos/api-client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Modal } from "../../components/Modal";
import { api, errorMessage, uuid } from "../../lib/api";
import { isApprovalCancelled, useApproval } from "../../lib/approval";
import { isFractionalUnit, money, qty, roundQty } from "../../lib/format";
import { deviceConfig } from "../../lib/hardware/config";
import { openDrawer } from "../../lib/hardware/print";
import { useSession } from "../../lib/session";
import { searchCatalog, useCatalog } from "./catalog";
import { gaveCash, printCreditNote, printInvoice, tookCash } from "./invoice";
import { PrintDocButton, SendBillButton } from "./InvoiceView";
import { PayModal } from "./PayModal";
import { WeighModal } from "./Register";
import {
  RefundMethodFields,
  ReturnTable,
  StoreCreditCode,
  defaultRefundMethod,
  refundMethodInput,
  refundedAs,
  useReturnLines,
  type RefundChoice,
} from "./Sales";
import {
  estimateCart,
  isParent,
  lineInput,
  newLine,
  resolveCode,
  saleError,
  unitPriceOf,
  useTillSetup,
  variantLabel,
  type CartLine,
  type Resolved,
} from "./till";
import { VariantPicker } from "./VariantPicker";

/**
 * Exchange: items of a sale come back and pay for new ones. The cashier sees the difference: the customer pays it
 * (any method), or gets it back the way they choose.
 */
export function ExchangeDialog({
  sid,
  sale,
  onClose,
  onDone,
}: {
  sid: string;
  sale: Sale;
  onClose: () => void;
  onDone: (newSaleId: string) => void;
}) {
  const { store, business, currency, pricesIncludeTax } = useSession();
  const qc = useQueryClient();
  const approve = useApproval();
  const catalog = useCatalog(sid);
  const { settings, rates } = useTillSetup(business?.id);
  const ret = useReturnLines(sale);
  const [lines, setLines] = useState<CartLine[]>([]);
  const [query, setQuery] = useState("");
  const [flash, setFlash] = useState<string | null>(null);
  const [weigh, setWeigh] = useState<CatalogItem | null>(null);
  const [variantOf, setVariantOf] = useState<CatalogItem | null>(null);
  const [method, setMethod] = useState<RefundChoice>(() => defaultRefundMethod(sale));
  const [creditDays, setCreditDays] = useState("");
  const [reason, setReason] = useState("");
  const [restock, setRestock] = useState(true);
  const [paying, setPaying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Exchange | null>(null);
  // Stable ids: a retried submit can't exchange twice.
  const [ids] = useState(() => ({ refund: uuid(), sale: uuid() }));

  const results = useMemo(() => searchCatalog(catalog.items, query, 8), [catalog.items, query]);
  const estimate = useMemo(
    () => estimateCart(lines, { rates, pricesIncludeTax, roundTo: business?.roundTo }),
    [lines, rates, pricesIncludeTax, business?.roundTo],
  );

  // The server's price for the new items (offers, tax, round-off), like the till.
  const quoteKey = JSON.stringify(lines.map(lineInput));
  const [quote, setQuote] = useState<{ key: string; sale: Sale } | null>(null);
  useEffect(() => {
    if (!lines.length) return;
    let stale = false;
    const t = setTimeout(() => {
      api.retail
        .quote(sid, { lines: lines.map(lineInput), customerId: sale.customerId ?? undefined })
        .then((q) => !stale && setQuote({ key: quoteKey, sale: q }))
        .catch(() => undefined);
    }, 300);
    return () => {
      stale = true;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey, sid]);
  const q = quote?.key === quoteKey ? quote.sale : null;
  const newTotal = lines.length ? (q ? q.total : estimate.total) : 0;
  const net = newTotal - ret.estimate;

  const add = (r: Resolved) => {
    setQuery("");
    if (r.scanCode) return r.quantity ? setLines((c) => [...c, newLine(r)]) : setFlash("Can't read the weight on that label");
    if (!r.pack && isParent(r.item)) return setVariantOf(r.item);
    if (!r.pack && isFractionalUnit(r.item.unit)) return setWeigh(r.item);
    setLines((c) => [...c, newLine(r, 1)]);
  };
  const submitSearch = async () => {
    const code = query.trim();
    if (!code) return;
    setFlash(null);
    try {
      const r = (await resolveCode(code, catalog, settings, null)) ?? (results[0] ? { item: results[0], pack: null } : null) ?? (await resolveCode(code, catalog, settings, sid));
      if (r) return add(r);
      setFlash(`No product for “${code}”`);
    } catch (e) {
      setFlash(errorMessage(e));
    }
    setQuery("");
  };

  const submit = async (payments: PaymentInput[]): Promise<string | null> => {
    setBusy(true);
    setError(null);
    try {
      const x = await approve(
        (pin) =>
          api.retail.exchange(sid, {
            saleId: sale.id,
            return: { id: ids.refund, lines: ret.lines, ...refundMethodInput(method, creditDays), reason: reason.trim() || undefined, restock },
            sale: {
              id: ids.sale,
              lines: lines.map(lineInput),
              payments,
              customerId: sale.customerId ?? undefined,
              occurredAt: new Date().toISOString(),
            },
            approvalPin: pin,
          }),
        `Exchange on ${sale.receiptNo}`,
      );
      void qc.invalidateQueries({ queryKey: ["sale", sid, sale.id] });
      void qc.invalidateQueries({ queryKey: ["sales", sid] });
      void qc.invalidateQueries({ queryKey: ["inventory", sid] });
      if (sale.customerId) void qc.invalidateQueries({ queryKey: ["customer-points"] });
      if ((tookCash(x.sale) || gaveCash(x.refund)) && deviceConfig().drawer) openDrawer().catch(() => undefined);
      setPaying(false);
      setDone(x);
      return null;
    } catch (e) {
      if (isApprovalCancelled(e)) return "Manager approval cancelled.";
      // The server names the amount it needs when ours was off (its offers and round-off decide).
      const msg = e instanceof ApiError && e.body.amount != null ? `${saleError(e)} — ${money(e.body.amount, currency)}` : saleError(e);
      if (!paying) setError(msg);
      return msg;
    } finally {
      setBusy(false);
    }
  };

  const extras = { timezone: store?.timezone, storePhone: store?.phone, footer: business?.receiptFooter };

  if (done) {
    return (
      <Modal
        title="Exchange done"
        onClose={() => onDone(done.sale.id)}
        footer={
          <>
            <PrintDocButton print={() => printInvoice(done.sale, extras)} label="Print invoice" />
            <PrintDocButton print={() => printCreditNote(sale, done.refund, extras)} label="Print credit note" />
            <SendBillButton sid={sid} sale={done.sale} />
            <button className="primary" autoFocus onClick={() => onDone(done.sale.id)}>
              Done
            </button>
          </>
        }
      >
        <div className="change-due">
          {done.net > 0 ? "Customer paid" : done.net < 0 ? `Give back (${refundedAs(sale, done.refund)})` : "Even exchange"}{" "}
          <strong>{money(Math.abs(done.net), currency)}</strong>
        </div>
        <p className="muted">
          New invoice {done.sale.receiptNo} · credit note {done.refund.creditNoteNo}
          {done.sale.pointsEarned > 0 && ` · ${done.sale.pointsEarned} points earned`}
        </p>
        {done.net < 0 && <StoreCreditCode sale={sale} refund={done.refund} />}
      </Modal>
    );
  }

  const ready = ret.lines.length > 0 && lines.length > 0 && !ret.invalid;

  return (
    <Modal
      title={`Exchange on ${sale.receiptNo}`}
      onClose={() => !busy && onClose()}
      wide
      footer={
        <>
          <span>
            {net > 0 ? "Customer pays " : net < 0 ? "Customer gets back " : "Even "}
            <strong>{money(Math.abs(net), currency)}</strong>
            <span className="muted small"> {q || !lines.length ? "" : "(estimate)"}</span>
          </span>
          <div className="spacer" />
          <button onClick={onClose} disabled={busy}>
            Cancel
          </button>
          {net > 0 ? (
            <button className="primary" disabled={!ready || busy} onClick={() => setPaying(true)}>
              Take payment…
            </button>
          ) : (
            <button className="primary" disabled={!ready || busy} onClick={() => void submit([])}>
              {busy ? "Saving…" : "Complete exchange"}
            </button>
          )}
        </>
      }
    >
      <h3>1. Items coming back</h3>
      <ReturnTable r={ret} />
      <p className="muted small">Worth about {money(ret.estimate, currency)}.</p>

      <h3>2. New items</h3>
      <input
        className="search"
        placeholder="Scan or search products"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), void submitSearch())}
        autoComplete="off"
      />
      {flash && <div className="flash error">{flash}</div>}
      {query && results.length > 0 && (
        <ul className="pick-list">
          {results.map((r) => (
            <li key={r.id}>
              <button className="pick-row" onClick={() => add({ item: r, pack: null })}>
                <span>
                  <strong>{r.name}</strong> <span className="muted small">{r.barcode || r.sku}</span>
                </span>
                <span>{money(r.storePrice, currency)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <table className="table compact">
        <tbody>
          {lines.map((l, i) => {
            const v = variantLabel(l.item.attributes);
            const ql = q?.lines[i];
            return (
              <tr key={l.key}>
                <td>
                  {l.item.name}
                  {v && !l.item.name.includes(v) && <span className="muted"> ({v})</span>}
                  {l.pack && l.pack.packSize > 1 && <span className="badge">{l.pack.label || `pack of ${l.pack.packSize}`}</span>}
                  {ql?.promotions.map((p) => (
                    <div key={p.id} className="ok-text small">
                      {p.name} −{money(p.amount, currency)}
                    </div>
                  ))}
                </td>
                <td className="num">{money(unitPriceOf(l), currency)}</td>
                <td className="num">
                  {l.scanCode ? (
                    qty(l.quantity, l.item.unit)
                  ) : (
                    <input
                      className="qty-input"
                      inputMode="decimal"
                      defaultValue={String(l.quantity)}
                      onBlur={(e) => {
                        const n = roundQty(Number(e.target.value));
                        if (Number.isFinite(n) && n > 0) setLines((c) => c.map((x) => (x.key === l.key ? { ...x, quantity: n } : x)));
                        else e.target.value = String(l.quantity);
                      }}
                    />
                  )}
                </td>
                <td className="num strong">{money(ql ? ql.total : estimate.lines[i].total, currency)}</td>
                <td>
                  <button className="icon-btn" aria-label="Remove" onClick={() => setLines((c) => c.filter((x) => x.key !== l.key))}>
                    ×
                  </button>
                </td>
              </tr>
            );
          })}
          {lines.length === 0 && (
            <tr>
              <td className="empty">Scan the items the customer takes instead.</td>
            </tr>
          )}
        </tbody>
      </table>
      {lines.length > 0 && <p className="muted small">New items: {money(newTotal, currency)}</p>}

      <div className="grid2">
        <RefundMethodFields
          sale={sale}
          label="If the customer gets money back"
          choice={method}
          onChoice={setMethod}
          days={creditDays}
          onDays={setCreditDays}
        />
        <label className="field">
          <span>Reason</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Wrong size…" />
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} />
        Put returned items back in stock
      </label>
      {error && <div className="banner error">{error}</div>}

      {weigh && (
        <WeighModal
          item={weigh}
          currency={currency}
          onClose={() => setWeigh(null)}
          onConfirm={(n) => {
            setLines((c) => [...c, newLine({ item: weigh, pack: null }, n)]);
            setWeigh(null);
          }}
        />
      )}
      {variantOf && (
        <VariantPicker
          sid={sid}
          parent={variantOf}
          items={catalog.items}
          currency={currency}
          onClose={() => setVariantOf(null)}
          onPick={(v) => {
            setVariantOf(null);
            add({ item: v, pack: null });
          }}
        />
      )}
      {paying && (
        <PayModal
          total={net}
          currency={currency}
          title="Exchange difference"
          completeLabel="Complete exchange"
          customer={sale.customerId ? { id: sale.customerId, name: sale.customerName } : null}
          refId={ids.sale}
          onClose={() => setPaying(false)}
          onComplete={submit}
        />
      )}
    </Modal>
  );
}
