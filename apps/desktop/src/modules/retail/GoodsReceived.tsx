import { parseMoney, toMoneyInput, type GRN, type GRNInput, type PurchaseOrder, type PurchaseReturn, type Unit } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime, money, qty, roundQty } from "../../lib/format";
import { useSession } from "../../lib/session";
import { parseQty, ProductSearch, useSuppliers, useTaxRates } from "./backoffice";

/** Goods received notes (the supplier's bill) and purchase returns (debit notes), for the Purchasing page. */

/** Where a goods-received form starts: blank, or the rest of a purchase order. */
export interface GRNStart {
  po?: PurchaseOrder;
}

export function GRNList({ sid, onOpen }: { sid: string; onOpen: (id: string) => void }) {
  const { store, currency } = useSession();
  const list = useQuery({ queryKey: ["grns", sid], queryFn: () => api.retail.grns(sid) });
  return (
    <>
      <ErrorBanner error={list.error} />
      <table className="table">
        <thead>
          <tr>
            <th>GRN</th>
            <th>Supplier</th>
            <th>Bill</th>
            <th>Received</th>
            <th className="num">Total</th>
            <th className="num">Returned</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((g) => (
            <tr key={g.id} className="clickable" onClick={() => onOpen(g.id)}>
              <td className="strong mono">{g.grnNo}</td>
              <td>{g.supplierName}</td>
              <td>
                {g.billNo || "—"}
                {g.billDate && <span className="muted small"> · {g.billDate}</span>}
              </td>
              <td className="muted small">{dateTime(g.createdAt, store?.timezone)}</td>
              <td className="num">{money(g.total, currency)}</td>
              <td className="num muted">{g.returned ? money(g.returned, currency) : "—"}</td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No goods received yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}

interface GRNLineDraft {
  productId: string;
  name: string;
  unit: Unit;
  qty: string;
  free: string;
  cost: string;
  taxRateId: string;
  batchNo: string;
  expiresOn: string;
  trackBatches: boolean | null;
}

/** Receive goods with the supplier's bill: stock in (with batches), cost and tax per line, freight spread on top. */
export function GRNForm({
  sid,
  start,
  onClose,
  onSaved,
}: {
  sid: string;
  start: GRNStart;
  onClose: () => void;
  onSaved: (g: GRN) => void;
}) {
  const { business, currency, store } = useSession();
  const bid = business?.id ?? "";
  const qc = useQueryClient();
  const suppliers = useSuppliers(bid);
  const rates = useTaxRates(bid);
  const po = start.po;
  const [f, setF] = useState({
    supplierId: po?.supplierId ?? "",
    billNo: "",
    billDate: "",
    charges: "",
    note: "",
  });
  const [lines, setLines] = useState<GRNLineDraft[]>(
    () =>
      po?.lines
        .filter((l) => l.quantity > l.received)
        .map((l) => ({
          productId: l.productId,
          name: l.name,
          unit: l.unit,
          qty: String(roundQty(l.quantity - l.received)),
          free: "",
          cost: toMoneyInput(l.cost, currency),
          taxRateId: "",
          batchNo: "",
          expiresOn: "",
          trackBatches: null,
        })) ?? [],
  );
  const [err, setErr] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (g: GRNInput) => api.retail.receiveGoods(sid, g),
    onSuccess: (g) => {
      for (const k of ["grns", "purchaseOrders", "inventory", "batches", "reorder"]) void qc.invalidateQueries({ queryKey: [k, sid] });
      void qc.invalidateQueries({ queryKey: ["suppliers", bid] });
      onSaved(g);
    },
  });

  const set = (i: number, k: keyof GRNLineDraft, v: string) => setLines((ls) => ls.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
  const submit = () => {
    if (!f.supplierId) return setErr("Choose the supplier.");
    if (!lines.length) return setErr("Add the products received.");
    const charges = f.charges.trim() ? parseMoney(f.charges, currency) : 0;
    if (!Number.isFinite(charges) || charges < 0) return setErr("Enter valid charges.");
    const out: GRNInput["lines"] = [];
    for (const l of lines) {
      const n = parseQty(l.qty, l.unit);
      const free = l.free.trim() ? parseQty(l.free, l.unit) : 0;
      const cost = parseMoney(l.cost, currency);
      if (!Number.isFinite(n) || n < 0 || !Number.isFinite(free) || free < 0 || n + free <= 0)
        return setErr(`Enter the quantity received of ${l.name}.`);
      if (!Number.isFinite(cost) || cost < 0) return setErr(`Enter a valid cost for ${l.name}.`);
      out.push({
        productId: l.productId,
        quantity: n,
        free: free || undefined,
        cost,
        taxRateId: l.taxRateId || undefined,
        batchNo: l.batchNo.trim() || undefined,
        expiresOn: l.expiresOn || null,
      });
    }
    setErr(null);
    save.mutate({
      supplierId: f.supplierId,
      poId: po?.id,
      billNo: f.billNo.trim() || undefined,
      billDate: f.billDate || null,
      note: f.note.trim() || undefined,
      charges: charges || undefined,
      lines: out,
    });
  };

  const subtotal = lines.reduce((s, l) => {
    const n = parseQty(l.qty, l.unit);
    const c = parseMoney(l.cost, currency);
    return s + (Number.isFinite(n) && Number.isFinite(c) ? Math.round(n * c) : 0);
  }, 0);

  return (
    <Modal
      title={po ? `Receive goods — ${po.poNo}` : "Receive goods"}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="muted">
            Before tax {money(subtotal, currency)}
            {store && ` · into ${store.name}`}
          </span>
          <div className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={save.isPending} onClick={submit}>
            {save.isPending ? "Saving…" : "Save and add to stock"}
          </button>
        </>
      }
    >
      <div className="grid3">
        <label className="field">
          <span>Supplier</span>
          <select value={f.supplierId} disabled={!!po} onChange={(e) => setF({ ...f, supplierId: e.target.value })}>
            <option value="">Choose…</option>
            {suppliers.data?.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
            {po && !suppliers.data?.some((s) => s.id === po.supplierId) && <option value={po.supplierId}>{po.supplierName}</option>}
          </select>
        </label>
        <label className="field">
          <span>Bill number</span>
          <input value={f.billNo} onChange={(e) => setF({ ...f, billNo: e.target.value })} />
        </label>
        <label className="field">
          <span>Bill date</span>
          <input type="date" value={f.billDate} onChange={(e) => setF({ ...f, billDate: e.target.value })} />
        </label>
        <label className="field">
          <span>Charges ({currency}): freight, loading…</span>
          <input inputMode="decimal" value={f.charges} onChange={(e) => setF({ ...f, charges: e.target.value })} />
        </label>
        <label className="field span2">
          <span>Note</span>
          <input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
        </label>
      </div>
      {bid && (
        <ProductSearch
          bid={bid}
          autoFocus={!po}
          onPick={(p) =>
            setLines((ls) => [
              ...ls,
              {
                productId: p.id,
                name: p.name,
                unit: p.unit,
                qty: "1",
                free: "",
                cost: toMoneyInput(p.cost, currency),
                taxRateId: p.taxRateId ?? "",
                batchNo: "",
                expiresOn: "",
                trackBatches: p.trackBatches,
              },
            ])
          }
        />
      )}
      <p className="muted small">Costs are per unit billed, before tax. Free units come in at no cost and lower the landed cost.</p>
      <table className="table compact">
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Qty</th>
            <th className="num">Free</th>
            <th className="num">Cost</th>
            <th>Tax</th>
            <th>Batch no.</th>
            <th>Expires</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td className="strong">
                {l.name}
                {l.unit !== "each" && <span className="muted small"> ({l.unit})</span>}
              </td>
              <td className="num">
                <input style={{ width: 70, textAlign: "right" }} inputMode="decimal" value={l.qty} onChange={(e) => set(i, "qty", e.target.value)} />
              </td>
              <td className="num">
                <input style={{ width: 60, textAlign: "right" }} inputMode="decimal" value={l.free} onChange={(e) => set(i, "free", e.target.value)} />
              </td>
              <td className="num">
                <input style={{ width: 90, textAlign: "right" }} inputMode="decimal" value={l.cost} onChange={(e) => set(i, "cost", e.target.value)} />
              </td>
              <td>
                <select value={l.taxRateId} onChange={(e) => set(i, "taxRateId", e.target.value)}>
                  <option value="">Product's rate</option>
                  {rates.data?.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input
                  style={{ width: 100 }}
                  value={l.batchNo}
                  placeholder={l.trackBatches === false ? "not tracked" : ""}
                  onChange={(e) => set(i, "batchNo", e.target.value)}
                />
              </td>
              <td>
                <input type="date" value={l.expiresOn} onChange={(e) => set(i, "expiresOn", e.target.value)} />
              </td>
              <td className="actions">
                <button className="small danger" onClick={() => setLines(lines.filter((_, j) => j !== i))}>
                  ×
                </button>
              </td>
            </tr>
          ))}
          {lines.length === 0 && (
            <tr>
              <td colSpan={8} className="empty">
                Search or scan the products received.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {err && <div className="banner error">{err}</div>}
      <ErrorBanner error={save.error} />
    </Modal>
  );
}

/** A saved goods-received note with the landed cost per line. */
export function GRNDialog({ sid, id, onClose, onReturn }: { sid: string; id: string; onClose: () => void; onReturn: (id: string) => void }) {
  const { store, currency } = useSession();
  const q = useQuery({ queryKey: ["grns", sid, "one", id], queryFn: () => api.retail.grn(sid, id) });
  const g = q.data;
  const returnable = g?.lines.some((l) => l.quantity + l.free > l.returned);
  return (
    <Modal
      title={g ? `Goods received ${g.grnNo}` : "Goods received"}
      onClose={onClose}
      wide
      footer={
        <>
          <div className="spacer" />
          <button onClick={onClose}>Close</button>
          {g && returnable && <button onClick={() => onReturn(g.id)}>Return to supplier</button>}
        </>
      }
    >
      <ErrorBanner error={q.error} />
      {g && (
        <>
          <dl className="kv">
            <dt>Supplier</dt>
            <dd>{g.supplierName}</dd>
            <dt>Bill</dt>
            <dd>
              {g.billNo || "—"}
              {g.billDate && ` · ${g.billDate}`}
            </dd>
            <dt>Received</dt>
            <dd>{dateTime(g.createdAt, store?.timezone)}</dd>
            {g.note && (
              <>
                <dt>Note</dt>
                <dd>{g.note}</dd>
              </>
            )}
          </dl>
          <table className="table compact" style={{ marginTop: 12 }}>
            <thead>
              <tr>
                <th>Product</th>
                <th>Batch</th>
                <th className="num">Qty</th>
                <th className="num">Free</th>
                <th className="num">Cost</th>
                <th className="num">Taxable</th>
                <th className="num">Tax</th>
                <th className="num">Landed cost / unit</th>
                <th className="num">Returned</th>
              </tr>
            </thead>
            <tbody>
              {g.lines.map((l) => (
                <tr key={l.id}>
                  <td className="strong">{l.name}</td>
                  <td className="small">
                    {l.batchNo || "—"}
                    {l.expiresOn && <span className="muted"> · exp {l.expiresOn}</span>}
                  </td>
                  <td className="num">{qty(l.quantity, l.unit)}</td>
                  <td className="num">{l.free ? qty(l.free, l.unit) : "—"}</td>
                  <td className="num">{money(l.cost, currency)}</td>
                  <td className="num">{money(l.taxable, currency)}</td>
                  <td className="num" title={l.components.map((c) => `${c.name} ${money(c.amount, currency)}`).join(", ")}>
                    {money(l.tax, currency)}
                  </td>
                  <td className="num strong">{money(l.landedCost, currency)}</td>
                  <td className="num muted">{l.returned ? qty(l.returned, l.unit) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <dl className="kv" style={{ marginTop: 12 }}>
            <dt>Subtotal</dt>
            <dd>{money(g.subtotal, currency)}</dd>
            <dt>Tax</dt>
            <dd>{money(g.tax, currency)}</dd>
            <dt>Charges</dt>
            <dd>{money(g.charges, currency)}</dd>
            <dt className="strong">Total owed</dt>
            <dd className="strong">{money(g.total, currency)}</dd>
            {g.returned > 0 && (
              <>
                <dt>Returned</dt>
                <dd>{money(g.returned, currency)}</dd>
              </>
            )}
          </dl>
        </>
      )}
    </Modal>
  );
}

export function ReturnList({ sid, onOpen }: { sid: string; onOpen: (id: string) => void }) {
  const { store, currency } = useSession();
  const list = useQuery({ queryKey: ["purchaseReturns", sid], queryFn: () => api.retail.purchaseReturns(sid) });
  return (
    <>
      <ErrorBanner error={list.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Debit note</th>
            <th>Supplier</th>
            <th>Reason</th>
            <th>Date</th>
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((r) => (
            <tr key={r.id} className="clickable" onClick={() => onOpen(r.id)}>
              <td className="strong mono">{r.debitNoteNo}</td>
              <td>{r.supplierName}</td>
              <td className="muted">{r.reason}</td>
              <td className="muted small">{dateTime(r.createdAt, store?.timezone)}</td>
              <td className="num">{money(r.total, currency)}</td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={5} className="empty">
                No purchase returns.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}

/** Return goods to a supplier: lines of a goods-received note (its cost and tax), or free lines. */
export function ReturnForm({
  sid,
  grnId,
  onClose,
  onSaved,
}: {
  sid: string;
  grnId?: string;
  onClose: () => void;
  onSaved: (r: PurchaseReturn) => void;
}) {
  const { business, currency } = useSession();
  const bid = business?.id ?? "";
  const qc = useQueryClient();
  const suppliers = useSuppliers(bid);
  const grn = useQuery({ queryKey: ["grns", sid, "one", grnId], queryFn: () => api.retail.grn(sid, grnId!), enabled: !!grnId });
  const [supplierId, setSupplierId] = useState("");
  const [reason, setReason] = useState("");
  const [back, setBack] = useState<Record<string, string>>({});
  const [free, setFree] = useState<{ productId: string; name: string; unit: Unit; qty: string; cost: string }[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const g = grn.data;
      if (g)
        return api.retail.returnToSupplier(sid, {
          supplierId: g.supplierId,
          grnId: g.id,
          reason: reason.trim() || undefined,
          lines: g.lines
            .filter((l) => back[l.id]?.trim())
            .map((l) => ({ grnLineId: l.id, quantity: parseQty(back[l.id], l.unit) })),
        });
      return api.retail.returnToSupplier(sid, {
        supplierId,
        reason: reason.trim() || undefined,
        lines: free.map((l) => ({ productId: l.productId, quantity: parseQty(l.qty, l.unit), cost: parseMoney(l.cost, currency) })),
      });
    },
    onSuccess: (r) => {
      for (const k of ["purchaseReturns", "grns", "inventory", "batches"]) void qc.invalidateQueries({ queryKey: [k, sid] });
      void qc.invalidateQueries({ queryKey: ["suppliers", bid] });
      onSaved(r);
    },
  });
  const submit = () => {
    const g = grn.data;
    if (g) {
      const chosen = g.lines.filter((l) => back[l.id]?.trim());
      if (!chosen.length) return setErr("Enter the quantity to return on at least one line.");
      for (const l of chosen) {
        const n = parseQty(back[l.id], l.unit);
        if (!Number.isFinite(n) || n <= 0 || n > roundQty(l.quantity + l.free - l.returned))
          return setErr(`${l.name}: return up to ${qty(roundQty(l.quantity + l.free - l.returned), l.unit)}.`);
      }
    } else {
      if (!supplierId) return setErr("Choose the supplier.");
      if (!free.length) return setErr("Add the products to return.");
      for (const l of free) {
        const n = parseQty(l.qty, l.unit);
        const c = parseMoney(l.cost, currency);
        if (!Number.isFinite(n) || n <= 0) return setErr(`Enter a quantity for ${l.name}.`);
        if (!Number.isFinite(c) || c < 0) return setErr(`Enter a valid cost for ${l.name}.`);
      }
    }
    setErr(null);
    save.mutate();
  };
  return (
    <Modal
      title={grn.data ? `Return to supplier — ${grn.data.grnNo}` : "Return to supplier"}
      onClose={onClose}
      wide
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={save.isPending || (!!grnId && !grn.data)} onClick={submit}>
            Save return
          </button>
        </>
      }
    >
      <ErrorBanner error={grn.error} />
      <div className="form-grid">
        {grnId ? (
          <label className="field">
            <span>Supplier</span>
            <input value={grn.data?.supplierName ?? ""} disabled />
          </label>
        ) : (
          <label className="field">
            <span>Supplier</span>
            <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">Choose…</option>
              {suppliers.data?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>Reason</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Damaged, expired, wrong item…" />
        </label>
      </div>
      {grn.data ? (
        <table className="table compact">
          <thead>
            <tr>
              <th>Product</th>
              <th>Batch</th>
              <th className="num">Received</th>
              <th className="num">Already returned</th>
              <th className="num">Return now</th>
            </tr>
          </thead>
          <tbody>
            {grn.data.lines.map((l) => (
              <tr key={l.id}>
                <td className="strong">{l.name}</td>
                <td className="small">{l.batchNo || "—"}</td>
                <td className="num">{qty(roundQty(l.quantity + l.free), l.unit)}</td>
                <td className="num muted">{l.returned ? qty(l.returned, l.unit) : "—"}</td>
                <td className="num">
                  <input
                    style={{ width: 90, textAlign: "right" }}
                    inputMode="decimal"
                    disabled={l.returned >= l.quantity + l.free}
                    value={back[l.id] ?? ""}
                    onChange={(e) => setBack({ ...back, [l.id]: e.target.value })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        !grnId && (
          <>
            {bid && (
              <ProductSearch
                bid={bid}
                onPick={(p) =>
                  !free.some((l) => l.productId === p.id) &&
                  setFree([...free, { productId: p.id, name: p.name, unit: p.unit, qty: "1", cost: toMoneyInput(p.cost, currency) }])
                }
              />
            )}
            <table className="table compact" style={{ marginTop: 12 }}>
              <thead>
                <tr>
                  <th>Product</th>
                  <th className="num">Quantity</th>
                  <th className="num">Cost ({currency})</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {free.map((l, i) => (
                  <tr key={l.productId}>
                    <td className="strong">{l.name}</td>
                    <td className="num">
                      <input
                        style={{ width: 90, textAlign: "right" }}
                        inputMode="decimal"
                        value={l.qty}
                        onChange={(e) => setFree(free.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))}
                      />
                    </td>
                    <td className="num">
                      <input
                        style={{ width: 90, textAlign: "right" }}
                        inputMode="decimal"
                        value={l.cost}
                        onChange={(e) => setFree(free.map((x, j) => (j === i ? { ...x, cost: e.target.value } : x)))}
                      />
                    </td>
                    <td className="actions">
                      <button className="small danger" onClick={() => setFree(free.filter((_, j) => j !== i))}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
                {free.length === 0 && (
                  <tr>
                    <td colSpan={4} className="empty">
                      Search the products to return, or open a goods-received note to return its lines.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </>
        )
      )}
      {err && <div className="banner error">{err}</div>}
      <ErrorBanner error={save.error} />
    </Modal>
  );
}

export function ReturnDialog({ sid, id, onClose }: { sid: string; id: string; onClose: () => void }) {
  const { store, currency } = useSession();
  const q = useQuery({ queryKey: ["purchaseReturns", sid, "one", id], queryFn: () => api.retail.purchaseReturn(sid, id) });
  const r = q.data;
  return (
    <Modal title={r ? `Debit note ${r.debitNoteNo}` : "Purchase return"} onClose={onClose} wide>
      <ErrorBanner error={q.error} />
      {r && (
        <>
          <dl className="kv">
            <dt>Supplier</dt>
            <dd>{r.supplierName}</dd>
            <dt>Date</dt>
            <dd>{dateTime(r.createdAt, store?.timezone)}</dd>
            {r.reason && (
              <>
                <dt>Reason</dt>
                <dd>{r.reason}</dd>
              </>
            )}
          </dl>
          <table className="table compact" style={{ marginTop: 12 }}>
            <thead>
              <tr>
                <th>Product</th>
                <th className="num">Quantity</th>
                <th className="num">Cost</th>
                <th className="num">Taxable</th>
                <th className="num">Tax</th>
              </tr>
            </thead>
            <tbody>
              {r.lines.map((l, i) => (
                <tr key={i}>
                  <td className="strong">{l.name}</td>
                  <td className="num">{qty(l.quantity)}</td>
                  <td className="num">{money(l.cost, currency)}</td>
                  <td className="num">{money(l.taxable, currency)}</td>
                  <td className="num">{money(l.tax, currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <dl className="kv" style={{ marginTop: 12 }}>
            <dt>Taxable</dt>
            <dd>{money(r.taxable, currency)}</dd>
            <dt>Tax</dt>
            <dd>{money(r.tax, currency)}</dd>
            <dt className="strong">Total</dt>
            <dd className="strong">{money(r.total, currency)}</dd>
          </dl>
        </>
      )}
    </Modal>
  );
}
