import { parseMoney, toMoneyInput, type Business, type PurchaseOrder, type Store, type Unit } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime, money, qty } from "../../lib/format";
import { escapeHtml, printHtml } from "../../lib/receipt";
import { useSession } from "../../lib/session";
import { parseQty, ProductSearch, statusText, useSuppliers } from "./backoffice";
import { GRNDialog, GRNForm, GRNList, ReturnDialog, ReturnForm, ReturnList, type GRNStart } from "./GoodsReceived";

type Tab = "orders" | "grns" | "returns" | "reorder";
const TABS: { id: Tab; label: string }[] = [
  { id: "orders", label: "Purchase orders" },
  { id: "grns", label: "Goods received" },
  { id: "returns", label: "Returns" },
  { id: "reorder", label: "Reorder" },
];

/** Buying from suppliers at this store: orders, goods received with the bill, returns and reorder suggestions. */
export function PurchasingPage() {
  const { store } = useSession();
  const sid = store?.id ?? "";
  const [tab, setTab] = useState<Tab>("orders");
  const [po, setPO] = useState<PurchaseOrder | "new" | null>(null);
  const [grnForm, setGRNForm] = useState<GRNStart | null>(null);
  const [grnId, setGRNId] = useState<string | null>(null);
  const [returnForm, setReturnForm] = useState<{ grnId?: string } | null>(null);
  const [returnId, setReturnId] = useState<string | null>(null);

  if (!store) return <div className="empty">Select a store.</div>;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Purchasing</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        {tab === "orders" && (
          <button className="primary" onClick={() => setPO("new")}>
            + New order
          </button>
        )}
        {tab === "grns" && (
          <button className="primary" onClick={() => setGRNForm({})}>
            + Receive goods
          </button>
        )}
        {tab === "returns" && (
          <button className="primary" onClick={() => setReturnForm({})}>
            + Return to supplier
          </button>
        )}
      </div>
      <nav className="seg" style={{ marginBottom: 12 }}>
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? "active" : ""} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>
      {tab === "orders" && <OrderList sid={sid} onOpen={setPO} />}
      {tab === "grns" && <GRNList sid={sid} onOpen={setGRNId} />}
      {tab === "returns" && <ReturnList sid={sid} onOpen={setReturnId} />}
      {tab === "reorder" && <Reorder sid={sid} onDrafted={(o) => (setTab("orders"), setPO(o))} />}

      {po && (
        <PODialog
          sid={sid}
          order={po === "new" ? null : po}
          onClose={() => setPO(null)}
          onReceive={(o) => (setPO(null), setGRNForm({ po: o }))}
        />
      )}
      {grnForm && (
        <GRNForm
          sid={sid}
          start={grnForm}
          onClose={() => setGRNForm(null)}
          onSaved={(g) => (setGRNForm(null), setTab("grns"), setGRNId(g.id))}
        />
      )}
      {grnId && (
        <GRNDialog sid={sid} id={grnId} onClose={() => setGRNId(null)} onReturn={(id) => (setGRNId(null), setReturnForm({ grnId: id }))} />
      )}
      {returnForm && (
        <ReturnForm
          sid={sid}
          grnId={returnForm.grnId}
          onClose={() => setReturnForm(null)}
          onSaved={(r) => (setReturnForm(null), setTab("returns"), setReturnId(r.id))}
        />
      )}
      {returnId && <ReturnDialog sid={sid} id={returnId} onClose={() => setReturnId(null)} />}
    </div>
  );
}

const PO_BADGE: Record<PurchaseOrder["status"], string> = {
  draft: "",
  sent: "warn",
  partly_received: "warn",
  received: "ok",
  cancelled: "danger",
};

function OrderList({ sid, onOpen }: { sid: string; onOpen: (o: PurchaseOrder) => void }) {
  const { store, currency } = useSession();
  const [status, setStatus] = useState<"open" | PurchaseOrder["status"] | "">("open");
  const list = useQuery({
    queryKey: ["purchaseOrders", sid, status],
    queryFn: () => api.retail.purchaseOrders(sid, status || undefined),
  });
  return (
    <>
      <div className="filters">
        <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="open">Open (draft, sent, part received)</option>
          <option value="draft">Drafts</option>
          <option value="sent">Sent</option>
          <option value="partly_received">Partly received</option>
          <option value="received">Received</option>
          <option value="cancelled">Cancelled</option>
          <option value="">All</option>
        </select>
      </div>
      <ErrorBanner error={list.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Order</th>
            <th>Supplier</th>
            <th>Status</th>
            <th>Expected</th>
            <th>Created</th>
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((o) => (
            <tr key={o.id} className="clickable" onClick={() => onOpen(o)}>
              <td className="strong mono">{o.poNo}</td>
              <td>{o.supplierName}</td>
              <td>
                <span className={`badge ${PO_BADGE[o.status]}`}>{statusText(o.status)}</span>
              </td>
              <td>{o.expectedOn ?? "—"}</td>
              <td className="muted small">{dateTime(o.createdAt, store?.timezone)}</td>
              <td className="num">{money(o.total, currency)}</td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No purchase orders.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}

interface EditLine {
  productId: string;
  name: string;
  unit: Unit;
  qty: string;
  cost: string;
  received: number;
}

/** A purchase order: drafts are edited here; sent ones can be printed, received or cancelled. */
function PODialog({
  sid,
  order,
  onClose,
  onReceive,
}: {
  sid: string;
  order: PurchaseOrder | null;
  onClose: () => void;
  onReceive: (o: PurchaseOrder) => void;
}) {
  const { business, store, currency } = useSession();
  const bid = business?.id ?? "";
  const qc = useQueryClient();
  const suppliers = useSuppliers(bid);
  const fresh = useQuery({
    queryKey: ["purchaseOrders", sid, "one", order?.id],
    queryFn: () => api.retail.purchaseOrder(sid, order!.id),
    enabled: !!order,
  });
  const o = fresh.data ?? order;
  const editable = !o || o.status === "draft";
  const [f, setF] = useState(() => ({
    supplierId: order?.supplierId ?? "",
    expectedOn: order?.expectedOn ?? "",
    note: order?.note ?? "",
  }));
  const [lines, setLines] = useState<EditLine[]>(
    () =>
      order?.lines.map((l) => ({
        productId: l.productId,
        name: l.name,
        unit: l.unit,
        qty: String(l.quantity),
        cost: toMoneyInput(l.cost, currency),
        received: l.received,
      })) ?? [],
  );
  const [err, setErr] = useState<string | null>(null);

  const refresh = (r: PurchaseOrder) => {
    qc.setQueryData(["purchaseOrders", sid, "one", r.id], r);
    void qc.invalidateQueries({ queryKey: ["purchaseOrders", sid] });
  };
  const save = useMutation({
    mutationFn: async (send: boolean) => {
      const input = {
        supplierId: f.supplierId,
        expectedOn: f.expectedOn || null,
        note: f.note.trim(),
        lines: lines.map((l) => ({ productId: l.productId, quantity: parseQty(l.qty, l.unit), cost: parseMoney(l.cost, currency) })),
      };
      if (!o) return api.retail.createPurchaseOrder(sid, { ...input, status: send ? "sent" : "draft" });
      const saved = await api.retail.updatePurchaseOrder(sid, o.id, input);
      return send ? api.retail.setPurchaseOrderStatus(sid, saved.id, "sent") : saved;
    },
    onSuccess: (r) => (refresh(r), onClose()),
  });
  const setStatus = useMutation({
    mutationFn: (s: "sent" | "cancelled") => api.retail.setPurchaseOrderStatus(sid, o!.id, s),
    onSuccess: refresh,
  });

  const submit = (send: boolean) => {
    if (!f.supplierId) return setErr("Choose a supplier.");
    if (!lines.length) return setErr("Add the products to order.");
    for (const l of lines) {
      const n = parseQty(l.qty, l.unit);
      const c = parseMoney(l.cost, currency);
      if (!Number.isFinite(n) || n <= 0) return setErr(`Enter a quantity for ${l.name}.`);
      if (!Number.isFinite(c) || c < 0) return setErr(`Enter a valid cost for ${l.name}.`);
    }
    setErr(null);
    save.mutate(send);
  };

  const total = lines.reduce((s, l) => {
    const n = parseQty(l.qty, l.unit);
    const c = parseMoney(l.cost, currency);
    return s + (Number.isFinite(n) && Number.isFinite(c) ? Math.round(n * c) : 0);
  }, 0);
  const canReceive = o && (o.status === "sent" || o.status === "partly_received");

  return (
    <Modal
      title={o ? `Purchase order ${o.poNo}` : "New purchase order"}
      onClose={onClose}
      wide
      footer={
        <>
          {o && o.status !== "received" && o.status !== "cancelled" && (
            <button
              className="danger"
              disabled={setStatus.isPending}
              onClick={() => confirm(`Cancel ${o.poNo}?`) && setStatus.mutate("cancelled")}
            >
              Cancel order
            </button>
          )}
          {o && business && store && <button onClick={() => void printPO(o, business, store)}>Print</button>}
          <div className="spacer" />
          <button onClick={onClose}>Close</button>
          {editable && (
            <>
              <button disabled={save.isPending} onClick={() => submit(false)}>
                Save draft
              </button>
              <button className="primary" disabled={save.isPending} onClick={() => submit(true)}>
                Save and send
              </button>
            </>
          )}
          {canReceive && (
            <button className="primary" onClick={() => onReceive(o)}>
              Receive goods
            </button>
          )}
        </>
      }
    >
      {o && (
        <p>
          <span className={`badge ${PO_BADGE[o.status]}`}>{statusText(o.status)}</span>{" "}
          <span className="muted small">created {dateTime(o.createdAt, store?.timezone)}</span>
        </p>
      )}
      <div className="grid3">
        <label className="field">
          <span>Supplier</span>
          <select value={f.supplierId} disabled={!editable} onChange={(e) => setF({ ...f, supplierId: e.target.value })}>
            <option value="">Choose…</option>
            {suppliers.data?.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
            {o && !suppliers.data?.some((s) => s.id === o.supplierId) && <option value={o.supplierId}>{o.supplierName}</option>}
          </select>
        </label>
        <label className="field">
          <span>Expected on</span>
          <input type="date" value={f.expectedOn} disabled={!editable} onChange={(e) => setF({ ...f, expectedOn: e.target.value })} />
        </label>
        <label className="field">
          <span>Note</span>
          <input value={f.note} disabled={!editable} onChange={(e) => setF({ ...f, note: e.target.value })} />
        </label>
      </div>
      {suppliers.data?.length === 0 && <div className="banner">No suppliers yet: add them under Suppliers first.</div>}
      {editable && bid && (
        <ProductSearch
          bid={bid}
          onPick={(p) =>
            !lines.some((l) => l.productId === p.id) &&
            setLines([...lines, { productId: p.id, name: p.name, unit: p.unit, qty: "1", cost: toMoneyInput(p.cost, currency), received: 0 }])
          }
        />
      )}
      <table className="table compact" style={{ marginTop: 12 }}>
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Quantity</th>
            <th className="num">Cost ({currency})</th>
            <th className="num">Amount</th>
            {!editable && <th className="num">Received</th>}
            {editable && <th />}
          </tr>
        </thead>
        <tbody>
          {(editable ? lines : []).map((l, i) => {
            const set = (k: "qty" | "cost", v: string) => setLines(lines.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
            const n = parseQty(l.qty, l.unit);
            const c = parseMoney(l.cost, currency);
            return (
              <tr key={l.productId}>
                <td className="strong">{l.name}</td>
                <td className="num">
                  <input className="qty-input" style={{ width: 90, textAlign: "right" }} inputMode="decimal" value={l.qty} onChange={(e) => set("qty", e.target.value)} />{" "}
                  {l.unit !== "each" && l.unit}
                </td>
                <td className="num">
                  <input style={{ width: 100, textAlign: "right" }} inputMode="decimal" value={l.cost} onChange={(e) => set("cost", e.target.value)} />
                </td>
                <td className="num">{Number.isFinite(n) && Number.isFinite(c) ? money(Math.round(n * c), currency) : "—"}</td>
                <td className="actions">
                  <button className="small danger" onClick={() => setLines(lines.filter((_, j) => j !== i))}>
                    Remove
                  </button>
                </td>
              </tr>
            );
          })}
          {!editable &&
            o.lines.map((l) => (
              <tr key={l.productId}>
                <td className="strong">{l.name}</td>
                <td className="num">{qty(l.quantity, l.unit)}</td>
                <td className="num">{money(l.cost, currency)}</td>
                <td className="num">{money(Math.round(l.quantity * l.cost), currency)}</td>
                <td className={`num ${l.received >= l.quantity ? "ok-text" : l.received > 0 ? "warn-text" : ""}`}>{qty(l.received, l.unit)}</td>
              </tr>
            ))}
          {editable && lines.length === 0 && (
            <tr>
              <td colSpan={5} className="empty">
                Search or scan the products to order.
              </td>
            </tr>
          )}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={3} className="strong">
              Total before tax
            </td>
            <td className="num strong">{money(editable ? total : o.total, currency)}</td>
            <td />
          </tr>
        </tfoot>
      </table>
      {err && <div className="banner error">{err}</div>}
      <ErrorBanner error={fresh.error ?? save.error ?? setStatus.error} />
    </Modal>
  );
}

/** A printable A4 purchase order. */
async function printPO(o: PurchaseOrder, business: Business, store: Store) {
  const e = escapeHtml;
  const m = (v: number) => e(money(v, business.currency));
  const rows = o.lines
    .map((l, i) => `<tr><td>${i + 1}</td><td>${e(l.name)}</td><td class="r">${e(qty(l.quantity, l.unit))}</td><td class="r">${m(l.cost)}</td><td class="r">${m(Math.round(l.quantity * l.cost))}</td></tr>`)
    .join("");
  const taxId = store.taxId || business.taxId;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${e(o.poNo)}</title><style>
@page{size:A4;margin:16mm}body{font:13px/1.4 system-ui,sans-serif;color:#000}
h1{font-size:20px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin-top:16px}
th,td{border-bottom:1px solid #ccc;padding:6px 4px;text-align:left}.r{text-align:right}.muted{color:#555}
.head{display:flex;justify-content:space-between;gap:24px}
</style></head><body>
<div class="head"><div><h1>Purchase order</h1><div>${e(o.poNo)}</div>
<div class="muted">${e(new Date(o.createdAt).toLocaleDateString(undefined, { timeZone: store.timezone }))}</div>
${o.expectedOn ? `<div>Expected by ${e(o.expectedOn)}</div>` : ""}</div>
<div><strong>${e(business.legalName || business.name)}</strong><div>${e(store.name)}</div>
<div class="muted">${e(store.address || business.address)}</div>
${taxId ? `<div>${e(business.taxIdLabel || "Tax ID")}: ${e(taxId)}</div>` : ""}</div></div>
<p><strong>To:</strong> ${e(o.supplierName)}</p>
<table><thead><tr><th>#</th><th>Item</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Amount</th></tr></thead>
<tbody>${rows}</tbody><tfoot><tr><th colspan="4">Total before tax</th><th class="r">${m(o.total)}</th></tr></tfoot></table>
${o.note ? `<p>${e(o.note)}</p>` : ""}
</body></html>`;
  await printHtml(html, { silent: false });
}

/** What to buy: stock under reorder level or short of the days of cover, by supplier last bought from. */
function Reorder({ sid, onDrafted }: { sid: string; onDrafted: (o: PurchaseOrder) => void }) {
  const { business, currency } = useSession();
  const suppliers = useSuppliers(business?.id ?? "");
  const [days, setDays] = useState("30");
  const [cover, setCover] = useState("14");
  const [params, setParams] = useState({ days: 30, coverDays: 14 });
  const [pick, setPick] = useState("");
  const list = useQuery({ queryKey: ["reorder", sid, params], queryFn: () => api.retail.reorder(sid, params) });
  const draft = useMutation({
    mutationFn: (d: { supplierId: string; productIds: string[] }) => api.retail.draftReorder(sid, { ...d, ...params }),
    onSuccess: onDrafted,
  });
  const groups = new Map<string, { name: string; items: NonNullable<typeof list.data> }>();
  for (const s of list.data ?? []) {
    const k = s.supplierId ?? "";
    if (!groups.has(k)) groups.set(k, { name: s.supplierName ?? "No supplier yet", items: [] });
    groups.get(k)!.items.push(s);
  }
  return (
    <>
      <form
        className="filters"
        onSubmit={(e) => {
          e.preventDefault();
          const d = Number(days);
          const c = Number(cover);
          if (Number.isInteger(d) && d > 0 && Number.isInteger(c) && c >= 0) setParams({ days: d, coverDays: c });
        }}
      >
        <label className="inline">
          Sales of the last
          <input style={{ width: 70 }} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
          days
        </label>
        <label className="inline">
          Cover
          <input style={{ width: 70 }} inputMode="numeric" value={cover} onChange={(e) => setCover(e.target.value)} />
          days
        </label>
        <button>Update</button>
      </form>
      <ErrorBanner error={list.error ?? draft.error} />
      {list.data?.length === 0 && <div className="empty">Nothing needs reordering.</div>}
      {[...groups.entries()].map(([supplierId, g]) => (
        <div key={supplierId} className="panel" style={{ marginBottom: 16 }}>
          <div className="section-head">
            <h3 style={{ margin: 0 }}>{g.name}</h3>
            <div className="spacer" />
            {!supplierId && (
              <select value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">Order from…</option>
                {suppliers.data?.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            )}
            <button
              className="primary"
              disabled={draft.isPending || !(supplierId || pick)}
              onClick={() => draft.mutate({ supplierId: supplierId || pick, productIds: g.items.map((s) => s.productId) })}
            >
              Draft order for supplier
            </button>
          </div>
          <table className="table compact">
            <thead>
              <tr>
                <th>Product</th>
                <th className="num">Stock</th>
                <th className="num">Reorder at</th>
                <th className="num">On order</th>
                <th className="num">Sold / day</th>
                <th className="num">Suggested</th>
                <th className="num">Cost</th>
              </tr>
            </thead>
            <tbody>
              {g.items.map((s) => (
                <tr key={s.productId}>
                  <td className="strong">{s.name}</td>
                  <td className={`num ${s.stock <= s.reorderLevel ? "warn-text" : ""}`}>{qty(s.stock, s.unit)}</td>
                  <td className="num">{qty(s.reorderLevel)}</td>
                  <td className="num">{qty(s.onOrder)}</td>
                  <td className="num">{qty(Math.round(s.perDay * 100) / 100)}</td>
                  <td className="num strong">{qty(s.suggested, s.unit)}</td>
                  <td className="num">{money(Math.round(s.suggested * s.cost), currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}
