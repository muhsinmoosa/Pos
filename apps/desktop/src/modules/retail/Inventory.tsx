import { parseMoney, toMoneyInput, type AdjustmentReason, type InventoryItem } from "@pos/api-client";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { Pager } from "../../components/Pager";
import { api } from "../../lib/api";
import { dateTime, isFractionalUnit, money, qty, roundQty } from "../../lib/format";
import { useSession } from "../../lib/session";

const LIMIT = 50;

const REASONS: { id: AdjustmentReason; label: string; help: string }[] = [
  { id: "receive", label: "Receive", help: "Goods received from a supplier (adds stock)." },
  { id: "count", label: "Count", help: "Stock take: set the quantity on hand to what you counted." },
  { id: "damage", label: "Damage / loss", help: "Damaged, expired or lost items (removes stock)." },
  { id: "return", label: "Return", help: "Items returned to stock (adds stock)." },
  { id: "correction", label: "Correction", help: "Fix a mistake; use a negative number to remove." },
];

export function InventoryPage() {
  const { store, currency } = useSession();
  const sid = store?.id ?? "";
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [lowStock, setLowStock] = useState(false);
  const [offset, setOffset] = useState(0);
  const [adjust, setAdjust] = useState<InventoryItem | null>(null);
  const [settings, setSettings] = useState<InventoryItem | null>(null);
  const [history, setHistory] = useState<InventoryItem | null>(null);

  useEffect(() => {
    const t = setTimeout(() => (setSearch(q), setOffset(0)), 250);
    return () => clearTimeout(t);
  }, [q]);

  const inv = useQuery({
    queryKey: ["inventory", sid, search, lowStock, offset],
    queryFn: () => api.retail.inventory(sid, { q: search || undefined, lowStock: lowStock || undefined, limit: LIMIT, offset }),
    enabled: !!sid,
    placeholderData: keepPreviousData,
  });

  if (!store) return <div className="empty">Select a store.</div>;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Inventory</h1>
        <span className="muted">{store.name}</span>
      </div>
      <div className="filters">
        <input className="search" placeholder="Search products" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={lowStock} onChange={(e) => (setLowStock(e.target.checked), setOffset(0))} />
          Low stock only
        </label>
      </div>
      <ErrorBanner error={inv.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Product</th>
            <th>Barcode</th>
            <th className="num">On hand</th>
            <th className="num">Reorder at</th>
            <th className="num">Price</th>
            <th>Updated</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {inv.data?.items.map((it) => {
            const low = it.quantity <= it.reorderLevel;
            return (
              <tr key={it.product.id}>
                <td className="strong">
                  {it.product.name}
                  {!it.product.active && <span className="badge small">inactive</span>}
                </td>
                <td className="mono">{it.product.barcode}</td>
                <td className={`num strong ${it.quantity <= 0 ? "error-text" : low ? "warn-text" : ""}`}>
                  {qty(it.quantity, it.product.unit)}
                </td>
                <td className="num">{qty(it.reorderLevel)}</td>
                <td className="num">
                  {money(it.priceOverride ?? it.product.price, currency)}
                  {it.priceOverride != null && <span className="badge small">store price</span>}
                </td>
                <td className="muted small">{it.updatedAt ? dateTime(it.updatedAt, store.timezone) : "—"}</td>
                <td className="actions">
                  <button className="small primary" onClick={() => setAdjust(it)}>
                    Adjust
                  </button>
                  <button className="small" onClick={() => setSettings(it)}>
                    Price / reorder
                  </button>
                  <button className="small" onClick={() => setHistory(it)}>
                    History
                  </button>
                </td>
              </tr>
            );
          })}
          {inv.data?.items.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                {lowStock ? "Nothing is below its reorder level." : "No products."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {inv.data && <Pager offset={offset} limit={LIMIT} total={inv.data.total} onChange={setOffset} />}
      {adjust && <AdjustDialog sid={sid} item={adjust} onClose={() => setAdjust(null)} />}
      {settings && <SettingsDialog sid={sid} item={settings} currency={currency} onClose={() => setSettings(null)} />}
      {history && <HistoryDialog sid={sid} item={history} timezone={store.timezone} onClose={() => setHistory(null)} />}
    </div>
  );
}

function AdjustDialog({ sid, item, onClose }: { sid: string; item: InventoryItem; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState<AdjustmentReason>("receive");
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const unit = item.product.unit;
  const n = roundQty(Number(text));
  const valid =
    text.trim() !== "" &&
    Number.isFinite(n) &&
    (isFractionalUnit(unit) || Number.isInteger(n)) &&
    (reason === "correction" ? n !== 0 : reason === "count" ? n >= 0 : n > 0);

  const body = () => {
    if (reason === "count") return { setTo: n };
    if (reason === "damage") return { change: -n };
    return { change: n };
  };
  const after = !valid ? null : reason === "count" ? n : roundQty(item.quantity + (body().change ?? 0));

  const m = useMutation({
    mutationFn: () => api.retail.adjustStock(sid, { productId: item.product.id, reason, note: note.trim() || undefined, ...body() }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["inventory", sid] });
      onClose();
    },
  });

  return (
    <Modal
      title={`Adjust stock — ${item.product.name}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || m.isPending} onClick={() => m.mutate()}>
            Save adjustment
          </button>
        </>
      }
    >
      <div className="seg">
        {REASONS.map((r) => (
          <button key={r.id} className={reason === r.id ? "active" : ""} onClick={() => setReason(r.id)}>
            {r.label}
          </button>
        ))}
      </div>
      <p className="muted small">{REASONS.find((r) => r.id === reason)?.help}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) m.mutate();
        }}
      >
        <label className="field">
          <span>{reason === "count" ? `Counted quantity (${unit})` : `Quantity (${unit})`}</span>
          <input className="xl-input" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} autoFocus />
        </label>
        <label className="field">
          <span>Note</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Invoice no., reason…" />
        </label>
      </form>
      <p>
        On hand: <strong>{qty(item.quantity, unit)}</strong>
        {after != null && (
          <>
            {" "}
            → <strong>{qty(after, unit)}</strong>
          </>
        )}
      </p>
      <ErrorBanner error={m.error} />
    </Modal>
  );
}

function SettingsDialog({
  sid,
  item,
  currency,
  onClose,
}: {
  sid: string;
  item: InventoryItem;
  currency: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [override, setOverride] = useState(item.priceOverride != null ? toMoneyInput(item.priceOverride, currency) : "");
  const [reorder, setReorder] = useState(String(item.reorderLevel));
  const [err, setErr] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: (s: { priceOverride: number | null; reorderLevel: number }) => api.retail.updateStockSettings(sid, item.product.id, s),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["inventory", sid] });
      onClose();
    },
  });
  const submit = () => {
    const po = override.trim() ? parseMoney(override, currency) : null;
    const rl = Number(reorder);
    if (po != null && (!Number.isFinite(po) || po < 0)) return setErr("Enter a valid price");
    if (!Number.isFinite(rl) || rl < 0) return setErr("Enter a valid reorder level");
    setErr(null);
    m.mutate({ priceOverride: po, reorderLevel: roundQty(rl) });
  };
  return (
    <Modal
      title={`Store settings — ${item.product.name}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={submit} disabled={m.isPending}>
            Save
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="field">
          <span>Store price ({currency}) — leave empty to use the catalog price {money(item.product.price, currency)}</span>
          <input inputMode="decimal" value={override} onChange={(e) => setOverride(e.target.value)} autoFocus />
        </label>
        <label className="field">
          <span>Reorder level ({item.product.unit})</span>
          <input inputMode="decimal" value={reorder} onChange={(e) => setReorder(e.target.value)} />
        </label>
        <button type="submit" hidden />
      </form>
      {err && <div className="banner error">{err}</div>}
      <ErrorBanner error={m.error} />
    </Modal>
  );
}

function HistoryDialog({
  sid,
  item,
  timezone,
  onClose,
}: {
  sid: string;
  item: InventoryItem;
  timezone: string;
  onClose: () => void;
}) {
  const mv = useQuery({ queryKey: ["movements", sid, item.product.id], queryFn: () => api.retail.movements(sid, item.product.id) });
  return (
    <Modal title={`Stock history — ${item.product.name}`} onClose={onClose} wide>
      <ErrorBanner error={mv.error} />
      {mv.isLoading && <p className="muted">Loading…</p>}
      <table className="table compact">
        <thead>
          <tr>
            <th>When</th>
            <th>Reason</th>
            <th className="num">Change</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {mv.data?.map((m) => (
            <tr key={m.id}>
              <td>{dateTime(m.createdAt, timezone)}</td>
              <td>
                <span className="badge">{m.reason}</span>
              </td>
              <td className={`num strong ${m.change < 0 ? "error-text" : "ok-text"}`}>
                {m.change > 0 ? "+" : ""}
                {qty(m.change, item.product.unit)}
              </td>
              <td className="muted">{m.note}</td>
            </tr>
          ))}
          {mv.data?.length === 0 && (
            <tr>
              <td colSpan={4} className="empty">
                No movements yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </Modal>
  );
}
