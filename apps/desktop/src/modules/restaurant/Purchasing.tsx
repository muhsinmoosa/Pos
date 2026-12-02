import { parseMoney, toMoneyInput, type GoodsReceipt, type PurchaseLine, type RestaurantPurchaseOrder, type StockLine } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime, qty, roundQty } from "../../lib/format";
import { NoOutlet, useOutlet } from "./common";
import { IngredientSelect, posQty } from "./menuForm";

type Tab = "orders" | "receipts";
const poStatusLabel: Record<RestaurantPurchaseOrder["status"], string> = { open: "Open", partial: "Part received", received: "Received", cancelled: "Cancelled" };
const poStatusTone: Record<RestaurantPurchaseOrder["status"], string> = { open: "", partial: "warn", received: "ok", cancelled: "danger" };

/** Lines left to receive on a PO. */
const outstanding = (po: RestaurantPurchaseOrder) => po.lines.filter((l) => l.quantity - l.received > 0);
const sum = (lines: PurchaseLine[], f: (l: PurchaseLine) => number) => roundQty(lines.reduce((s, l) => s + f(l), 0));

/** Managers (core can_purchase): purchase orders to suppliers and goods received against them (stock goes up). */
export function PurchasingPage() {
  const { store } = useOutlet();
  const [tab, setTab] = useState<Tab>("orders");
  const [receive, setReceive] = useState<RestaurantPurchaseOrder | "new" | null>(null);
  if (!store) return <NoOutlet />;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Purchasing</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        <button className="primary" onClick={() => setReceive("new")}>
          Receive goods
        </button>
      </div>
      <div className="seg" style={{ marginBottom: 12 }}>
        <button className={tab === "orders" ? "active" : ""} onClick={() => setTab("orders")}>
          Purchase orders
        </button>
        <button className={tab === "receipts" ? "active" : ""} onClick={() => setTab("receipts")}>
          Goods received
        </button>
      </div>
      {tab === "orders" ? <PurchaseOrders onReceive={setReceive} /> : <GoodsReceipts />}
      {receive && <ReceiveDialog po={receive === "new" ? null : receive} onClose={() => setReceive(null)} onDone={() => setTab("receipts")} />}
    </div>
  );
}

/** Suppliers (core) and the outlet's ingredients with stock, for the forms. */
function usePurchasingData() {
  const { bid, sid } = useOutlet();
  const suppliers = useQuery({ queryKey: ["suppliers", bid, "all"], queryFn: () => api.suppliers(bid, { limit: 200 }), enabled: !!bid });
  const stock = useQuery({ queryKey: ["restaurant", "stock", sid, false], queryFn: () => api.restaurant.stock(sid), enabled: !!sid });
  return { suppliers, stock };
}

// ---------- Purchase orders ----------

function PurchaseOrders({ onReceive }: { onReceive: (po: RestaurantPurchaseOrder) => void }) {
  const { sid, tz, m } = useOutlet();
  const [status, setStatus] = useState<RestaurantPurchaseOrder["status"] | "">("");
  const [create, setCreate] = useState(false);
  const [open, setOpen] = useState<RestaurantPurchaseOrder | null>(null);
  const pos = useQuery({ queryKey: ["restaurant", "purchase-orders", sid, status], queryFn: () => api.restaurant.purchaseOrders(sid, status || undefined) });
  return (
    <section>
      <div className="filters">
        <select value={status} onChange={(e) => setStatus(e.target.value as RestaurantPurchaseOrder["status"] | "")} aria-label="Status">
          <option value="">All</option>
          {(Object.keys(poStatusLabel) as RestaurantPurchaseOrder["status"][]).map((s) => (
            <option key={s} value={s}>
              {poStatusLabel[s]}
            </option>
          ))}
        </select>
        <div className="spacer" />
        <button className="primary" onClick={() => setCreate(true)}>
          + Purchase order
        </button>
      </div>
      <ErrorBanner error={pos.error} />
      <table className="table">
        <thead>
          <tr>
            <th>PO</th>
            <th>Date</th>
            <th>Supplier</th>
            <th>Expected</th>
            <th>Status</th>
            <th className="num">Received</th>
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {pos.data?.map((po) => {
            const ordered = sum(po.lines, (l) => l.quantity);
            const got = sum(po.lines, (l) => Math.min(l.received, l.quantity));
            return (
              <tr key={po.id} className="clickable" onClick={() => setOpen(po)}>
                <td className="mono strong">{po.poNo}</td>
                <td>{dateTime(po.createdAt, tz)}</td>
                <td>{po.supplier.name}</td>
                <td>{po.expectedOn ?? "—"}</td>
                <td>
                  <span className={`badge ${poStatusTone[po.status]}`}>{poStatusLabel[po.status]}</span>
                </td>
                <td className="num">{ordered ? `${Math.round((got / ordered) * 100)}%` : "—"}</td>
                <td className="num strong">{m(po.total)}</td>
              </tr>
            );
          })}
          {pos.data?.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                No purchase orders.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {create && <CreatePO onClose={() => setCreate(false)} />}
      {open && (
        <PODialog
          po={open}
          onClose={() => setOpen(null)}
          onReceive={() => {
            onReceive(open);
            setOpen(null);
          }}
        />
      )}
    </section>
  );
}

function PODialog({ po, onClose, onReceive }: { po: RestaurantPurchaseOrder; onClose: () => void; onReceive: () => void }) {
  const { sid, tz, m } = useOutlet();
  const qc = useQueryClient();
  // The list may be stale; read the PO itself.
  const cur = useQuery({ queryKey: ["restaurant", "purchase-order", sid, po.id], queryFn: () => api.restaurant.purchaseOrder(sid, po.id), initialData: po });
  const p = cur.data;
  const cancel = useMutation({
    mutationFn: () => api.restaurant.cancelPurchaseOrder(sid, po.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["restaurant", "purchase-orders", sid] });
      onClose();
    },
  });
  const live = p.status === "open" || p.status === "partial";
  return (
    <Modal
      title={`${p.poNo} — ${p.supplier.name}`}
      onClose={onClose}
      wide
      footer={
        <>
          {live && (
            <button className="danger" disabled={cancel.isPending} onClick={() => confirm(`Cancel ${p.poNo}?`) && cancel.mutate()}>
              Cancel PO
            </button>
          )}
          <div className="spacer" />
          <button onClick={onClose}>Close</button>
          {live && (
            <button className="primary" onClick={onReceive}>
              Receive goods
            </button>
          )}
        </>
      }
    >
      <p className="muted">
        {dateTime(p.createdAt, tz)} · <span className={`badge ${poStatusTone[p.status]}`}>{poStatusLabel[p.status]}</span>
        {p.expectedOn && ` · expected ${p.expectedOn}`}
        {p.note && ` · ${p.note}`}
      </p>
      <ErrorBanner error={cur.error ?? cancel.error} />
      <table className="table compact">
        <thead>
          <tr>
            <th>Ingredient</th>
            <th className="num">Ordered</th>
            <th className="num">Received</th>
            <th className="num">Unit cost</th>
            <th className="num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {p.lines.map((l) => (
            <tr key={l.ingredientId}>
              <td>{l.name}</td>
              <td className="num">{qty(l.quantity, l.unit)}</td>
              <td className={`num ${l.received >= l.quantity ? "ok-text" : l.received > 0 ? "warn-text" : ""}`}>{qty(l.received, l.unit)}</td>
              <td className="num">{m(l.unitCost)}</td>
              <td className="num">{m(l.amount)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={4} className="strong">
              Total
            </td>
            <td className="num strong">{m(p.total)}</td>
          </tr>
        </tfoot>
      </table>
    </Modal>
  );
}

type LineRow = { ingredientId: string; quantity: string; unitCost: string };

/** Ingredient lines with quantity and unit cost; picking an ingredient fills in its current cost. */
function LinesEditor({ rows, setRows, stock }: { rows: LineRow[]; setRows: (f: (cur: LineRow[]) => LineRow[]) => void; stock: StockLine[] }) {
  const { m, currency } = useOutlet();
  const byId = useMemo(() => new Map(stock.map((l) => [l.ingredient.id, l])), [stock]);
  const ingredients = stock.map((l) => l.ingredient);
  const taken = rows.map((r) => r.ingredientId);
  const set = (i: number, p: Partial<LineRow>) => setRows((cur) => cur.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const total = rows.reduce((s, r) => {
    const q = posQty(r.quantity);
    const c = parseMoney(r.unitCost, currency);
    return Number.isFinite(q) && Number.isFinite(c) ? s + Math.round(q * c) : s;
  }, 0);
  return (
    <>
      <table className="table compact">
        <thead>
          <tr>
            <th>Ingredient</th>
            <th className="num">Quantity</th>
            <th className="num">Unit cost</th>
            <th className="num">Amount</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const l = byId.get(r.ingredientId);
            const q = posQty(r.quantity);
            const c = parseMoney(r.unitCost, currency);
            return (
              <tr key={i}>
                <td>
                  <IngredientSelect
                    ingredients={ingredients}
                    value={r.ingredientId}
                    taken={taken}
                    onChange={(id) => {
                      const g = byId.get(id)?.ingredient;
                      set(i, { ingredientId: id, ...(g && !r.unitCost ? { unitCost: toMoneyInput(g.cost, currency) } : {}) });
                    }}
                  />
                  {l && <span className="muted small"> {qty(l.quantity, l.ingredient.unit)} on hand</span>}
                </td>
                <td className="num">
                  <input
                    className={`qty-input${r.quantity && !Number.isFinite(q) ? " invalid" : ""}`}
                    inputMode="decimal"
                    value={r.quantity}
                    onChange={(e) => set(i, { quantity: e.target.value })}
                    aria-label="Quantity"
                  />{" "}
                  <span className="muted small">{l?.ingredient.unit}</span>
                </td>
                <td className="num">
                  <input
                    className={`qty-input${r.unitCost && !Number.isFinite(c) ? " invalid" : ""}`}
                    inputMode="decimal"
                    value={r.unitCost}
                    onChange={(e) => set(i, { unitCost: e.target.value })}
                    aria-label="Unit cost"
                  />
                </td>
                <td className="num">{Number.isFinite(q) && Number.isFinite(c) ? m(Math.round(q * c)) : "—"}</td>
                <td>
                  <button type="button" className="icon-btn" onClick={() => setRows((cur) => cur.filter((_, j) => j !== i))} aria-label="Remove line">
                    ×
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="row" style={{ marginTop: 8 }}>
        <button type="button" className="small" disabled={rows.length >= 200 || !ingredients.length} onClick={() => setRows((cur) => [...cur, { ingredientId: "", quantity: "", unitCost: "" }])}>
          + Ingredient
        </button>
        <div className="spacer" />
        <span>
          Subtotal <strong>{m(total)}</strong>
        </span>
      </div>
    </>
  );
}

/** Lines ready to send, or null when one is incomplete. */
function linesOut(rows: LineRow[], currency: string) {
  const out = rows.map((r) => ({ ingredientId: r.ingredientId, quantity: posQty(r.quantity), unitCost: parseMoney(r.unitCost, currency) }));
  return out.length && out.every((l) => l.ingredientId && Number.isFinite(l.quantity) && Number.isFinite(l.unitCost) && l.unitCost >= 0) ? out : null;
}

function SupplierSelect({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { suppliers } = usePurchasingData();
  return (
    <label className="field">
      <span>Supplier</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} autoFocus>
        <option value="">— choose —</option>
        {suppliers.data?.items
          .filter((s) => !s.archived || s.id === value)
          .map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
      </select>
      {suppliers.data?.items.length === 0 && <span className="muted small">No suppliers yet: add them on the Suppliers page.</span>}
      <ErrorBanner error={suppliers.error} />
    </label>
  );
}

function CreatePO({ onClose }: { onClose: () => void }) {
  const { sid, currency } = useOutlet();
  const qc = useQueryClient();
  const { stock } = usePurchasingData();
  const [supplierId, setSupplierId] = useState("");
  const [expectedOn, setExpectedOn] = useState("");
  const [note, setNote] = useState("");
  const [rows, setRows] = useState<LineRow[]>([{ ingredientId: "", quantity: "", unitCost: "" }]);
  const lines = linesOut(rows, currency);
  const valid = supplierId && lines;
  const save = useMutation({
    mutationFn: () => api.restaurant.createPurchaseOrder(sid, { supplierId, expectedOn: expectedOn || undefined, note: note.trim() || undefined, lines: lines! }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["restaurant", "purchase-orders", sid] });
      onClose();
    },
  });
  return (
    <Modal
      title="New purchase order"
      onClose={onClose}
      wide
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
            Create
          </button>
        </>
      }
    >
      <div className="grid3">
        <SupplierSelect value={supplierId} onChange={setSupplierId} />
        <label className="field">
          <span>Expected on (optional)</span>
          <input type="date" value={expectedOn} onChange={(e) => setExpectedOn(e.target.value)} />
        </label>
        <label className="field">
          <span>Note (optional)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
        </label>
      </div>
      <ErrorBanner error={stock.error} />
      <LinesEditor rows={rows} setRows={setRows} stock={stock.data ?? []} />
      <ErrorBanner error={save.error} />
    </Modal>
  );
}

// ---------- Goods received ----------

/** Receive goods: from a supplier, optionally against one of their open POs (its outstanding lines are filled in). */
function ReceiveDialog({ po, onClose, onDone }: { po: RestaurantPurchaseOrder | null; onClose: () => void; onDone: () => void }) {
  const { sid, currency, m } = useOutlet();
  const qc = useQueryClient();
  const { stock } = usePurchasingData();
  const openPOs = useQuery({
    queryKey: ["restaurant", "purchase-orders", sid, "receivable"],
    queryFn: async () => [...(await api.restaurant.purchaseOrders(sid, "open")), ...(await api.restaurant.purchaseOrders(sid, "partial"))],
  });
  const fromPO = (p: RestaurantPurchaseOrder): LineRow[] =>
    outstanding(p).map((l) => ({ ingredientId: l.ingredientId, quantity: String(roundQty(l.quantity - l.received)), unitCost: toMoneyInput(l.unitCost, currency) }));
  const [supplierId, setSupplierId] = useState(po?.supplier.id ?? "");
  const [poId, setPoId] = useState(po?.id ?? "");
  const [billNo, setBillNo] = useState("");
  const [tax, setTax] = useState("");
  const [note, setNote] = useState("");
  const [rows, setRows] = useState<LineRow[]>(po ? fromPO(po) : [{ ingredientId: "", quantity: "", unitCost: "" }]);
  const supplierPOs = (openPOs.data ?? []).filter((p) => p.supplier.id === supplierId);
  const lines = linesOut(rows, currency);
  const taxMinor = tax.trim() ? parseMoney(tax, currency) : 0;
  const subtotal = lines ? lines.reduce((s, l) => s + Math.round(l.quantity * l.unitCost), 0) : 0;
  const valid = supplierId && lines && Number.isFinite(taxMinor) && taxMinor >= 0;
  const save = useMutation({
    mutationFn: () =>
      api.restaurant.receiveGoods(sid, {
        supplierId,
        purchaseOrderId: poId || undefined,
        supplierBillNo: billNo.trim() || undefined,
        tax: taxMinor,
        note: note.trim() || undefined,
        lines: lines!,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["restaurant", "goods-receipts", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "purchase-orders", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "purchase-order", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "stock", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "ingredients"] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "menu", sid] });
      onDone();
      onClose();
    },
  });
  return (
    <Modal
      title={po ? `Receive ${po.poNo}` : "Receive goods"}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="muted">
            Subtotal {m(subtotal)} + tax {m(Number.isFinite(taxMinor) ? taxMinor : 0)} = <strong>{m(subtotal + (Number.isFinite(taxMinor) ? taxMinor : 0))}</strong>
          </span>
          <div className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
            Receive
          </button>
        </>
      }
    >
      <p className="muted small">Stock goes up, each ingredient's cost becomes the price paid, and the bill goes on the supplier's account.</p>
      <div className="grid3">
        <SupplierSelect
          value={supplierId}
          onChange={(id) => {
            setSupplierId(id);
            if (poId) {
              setPoId("");
              setRows([{ ingredientId: "", quantity: "", unitCost: "" }]);
            }
          }}
        />
        <label className="field">
          <span>Against purchase order (optional)</span>
          <select
            value={poId}
            disabled={!supplierId}
            onChange={(e) => {
              setPoId(e.target.value);
              const p = supplierPOs.find((x) => x.id === e.target.value);
              if (p) setRows(fromPO(p));
            }}
          >
            <option value="">— none —</option>
            {supplierPOs.map((p) => (
              <option key={p.id} value={p.id}>
                {p.poNo} ({poStatusLabel[p.status]})
              </option>
            ))}
            {po && !supplierPOs.some((p) => p.id === po.id) && <option value={po.id}>{po.poNo}</option>}
          </select>
        </label>
        <label className="field">
          <span>Supplier bill no. (optional)</span>
          <input value={billNo} onChange={(e) => setBillNo(e.target.value)} maxLength={60} />
        </label>
      </div>
      <ErrorBanner error={stock.error ?? openPOs.error} />
      <LinesEditor rows={rows} setRows={setRows} stock={stock.data ?? []} />
      <div className="grid2" style={{ marginTop: 8 }}>
        <label className="field">
          <span>Tax on the bill</span>
          <input value={tax} onChange={(e) => setTax(e.target.value)} inputMode="decimal" placeholder="0" className={Number.isFinite(taxMinor) ? "" : "invalid"} />
        </label>
        <label className="field">
          <span>Note (optional)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
        </label>
      </div>
      <ErrorBanner error={save.error} />
    </Modal>
  );
}

function GoodsReceipts() {
  const { sid, tz, m } = useOutlet();
  const grns = useQuery({ queryKey: ["restaurant", "goods-receipts", sid], queryFn: () => api.restaurant.goodsReceipts(sid) });
  const pos = useQuery({ queryKey: ["restaurant", "purchase-orders", sid, ""], queryFn: () => api.restaurant.purchaseOrders(sid) });
  const poNo = useMemo(() => new Map((pos.data ?? []).map((p) => [p.id, p.poNo])), [pos.data]);
  const [open, setOpen] = useState<GoodsReceipt | null>(null);
  return (
    <section>
      <ErrorBanner error={grns.error} />
      <table className="table">
        <thead>
          <tr>
            <th>GRN</th>
            <th>Date</th>
            <th>Supplier</th>
            <th>Bill no.</th>
            <th>PO</th>
            <th className="num">Subtotal</th>
            <th className="num">Tax</th>
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {grns.data?.map((g) => (
            <tr key={g.id} className="clickable" onClick={() => setOpen(g)}>
              <td className="mono strong">{g.grnNo}</td>
              <td>{dateTime(g.createdAt, tz)}</td>
              <td>{g.supplier.name}</td>
              <td>{g.supplierBillNo || <span className="muted">—</span>}</td>
              <td className="mono">{g.purchaseOrderId ? (poNo.get(g.purchaseOrderId) ?? "PO") : <span className="muted">—</span>}</td>
              <td className="num">{m(g.subtotal)}</td>
              <td className="num">{m(g.tax)}</td>
              <td className="num strong">{m(g.total)}</td>
            </tr>
          ))}
          {grns.data?.length === 0 && (
            <tr>
              <td colSpan={8} className="empty">
                Nothing received yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {open && <GRNDialog g={open} onClose={() => setOpen(null)} />}
    </section>
  );
}

function GRNDialog({ g, onClose }: { g: GoodsReceipt; onClose: () => void }) {
  const { sid, tz, m } = useOutlet();
  const cur = useQuery({ queryKey: ["restaurant", "goods-receipt", sid, g.id], queryFn: () => api.restaurant.goodsReceipt(sid, g.id), initialData: g });
  const r = cur.data;
  return (
    <Modal title={`${r.grnNo} — ${r.supplier.name}`} onClose={onClose} wide>
      <p className="muted">
        {dateTime(r.createdAt, tz)}
        {r.supplierBillNo && ` · bill ${r.supplierBillNo}`}
        {r.note && ` · ${r.note}`}
      </p>
      <ErrorBanner error={cur.error} />
      <table className="table compact">
        <thead>
          <tr>
            <th>Ingredient</th>
            <th className="num">Quantity</th>
            <th className="num">Unit cost</th>
            <th className="num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {r.lines.map((l) => (
            <tr key={l.ingredientId}>
              <td>{l.name}</td>
              <td className="num">{qty(l.quantity, l.unit)}</td>
              <td className="num">{m(l.unitCost)}</td>
              <td className="num">{m(l.amount)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={3}>Subtotal</td>
            <td className="num">{m(r.subtotal)}</td>
          </tr>
          <tr>
            <td colSpan={3}>Tax</td>
            <td className="num">{m(r.tax)}</td>
          </tr>
          <tr>
            <td colSpan={3} className="strong">
              Total
            </td>
            <td className="num strong">{m(r.total)}</td>
          </tr>
        </tfoot>
      </table>
    </Modal>
  );
}
