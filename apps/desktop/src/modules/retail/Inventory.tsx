import { parseMoney, toMoneyInput, type AdjustmentReason, type Batch, type InventoryItem } from "@pos/api-client";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { Pager } from "../../components/Pager";
import { api } from "../../lib/api";
import { dateTime, isFractionalUnit, money, qty, roundQty } from "../../lib/format";
import { useSession } from "../../lib/session";
import { daysLeftText, MOVEMENT_LABEL } from "./backoffice";

const LIMIT = 50;

const REASONS: { id: AdjustmentReason; label: string; help: string }[] = [
  { id: "receive", label: "Receive", help: "Goods received from a supplier (adds stock)." },
  { id: "count", label: "Count", help: "Stock take: set the quantity on hand to what you counted." },
  { id: "damage", label: "Damage / loss", help: "Damaged or lost items (removes stock)." },
  { id: "expired", label: "Expired", help: "Expired items written off (removes stock)." },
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
  const [batches, setBatches] = useState<InventoryItem | null>(null);
  const [view, setView] = useState<"stock" | "expiry">("stock");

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
  const chain = useQuery({ queryKey: ["retailStoreChain", sid], queryFn: () => api.retail.storeChain(sid), enabled: !!sid });

  if (!store) return <div className="empty">Select a store.</div>;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Inventory</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        <div className="seg">
          <button className={view === "stock" ? "active" : ""} onClick={() => setView("stock")}>
            Stock
          </button>
          <button className={view === "expiry" ? "active" : ""} onClick={() => setView("expiry")}>
            Expiry report
          </button>
        </div>
      </div>
      {view === "expiry" ? (
        <ExpiryReport sid={sid} timezone={store.timezone} currency={currency} />
      ) : (
        <>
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
                      {it.nextExpiry && <div className="muted small">next expiry {it.nextExpiry}</div>}
                    </td>
                    <td className="num">{qty(it.reorderLevel)}</td>
                    <td className="num">
                      {money(it.priceOverride ?? it.zonePrice ?? it.product.price, currency)}
                      {it.priceOverride != null ? (
                        <span className="badge small">store price</span>
                      ) : (
                        it.zonePrice != null && <span className="badge small">zone price</span>
                      )}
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
                      {it.product.trackBatches && (
                        <button className="small" onClick={() => setBatches(it)}>
                          Batches
                        </button>
                      )}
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
        </>
      )}
      {adjust && <AdjustDialog sid={sid} item={adjust} onClose={() => setAdjust(null)} />}
      {settings && (
        <SettingsDialog sid={sid} item={settings} currency={currency} locked={!!chain.data?.pricesLocked} onClose={() => setSettings(null)} />
      )}
      {history && <HistoryDialog sid={sid} item={history} timezone={store.timezone} onClose={() => setHistory(null)} />}
      {batches && <BatchesDialog sid={sid} item={batches} currency={currency} onClose={() => setBatches(null)} />}
    </div>
  );
}

function AdjustDialog({ sid, item, onClose }: { sid: string; item: InventoryItem; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState<AdjustmentReason>("receive");
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [batchNo, setBatchNo] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [batchId, setBatchId] = useState("");
  const unit = item.product.unit;
  const tracked = item.product.trackBatches;
  const out = reason === "damage" || reason === "expired";
  const batches = useQuery({
    queryKey: ["batches", sid, item.product.id],
    queryFn: () => api.retail.batches(sid, { productId: item.product.id }),
    enabled: tracked,
  });
  const n = roundQty(Number(text));
  const valid =
    text.trim() !== "" &&
    Number.isFinite(n) &&
    (isFractionalUnit(unit) || Number.isInteger(n)) &&
    (reason === "correction" ? n !== 0 : reason === "count" ? n >= 0 : n > 0);

  const body = () => {
    if (reason === "count") return { setTo: n };
    if (out) return { change: -n, batchId: tracked && batchId ? batchId : undefined };
    if (tracked && reason === "receive") return { change: n, batchNo: batchNo.trim() || undefined, expiresOn: expiresOn || null };
    return { change: n };
  };
  const after = !valid ? null : reason === "count" ? n : roundQty(item.quantity + (body().change ?? 0));

  const m = useMutation({
    mutationFn: () => api.retail.adjustStock(sid, { productId: item.product.id, reason, note: note.trim() || undefined, ...body() }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["inventory", sid] });
      void qc.invalidateQueries({ queryKey: ["batches", sid] });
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
        {tracked && reason === "receive" && (
          <div className="form-grid">
            <label className="field">
              <span>Batch number</span>
              <input value={batchNo} onChange={(e) => setBatchNo(e.target.value)} />
            </label>
            <label className="field">
              <span>Expires on</span>
              <input type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} />
            </label>
          </div>
        )}
        {tracked && out && (
          <label className="field">
            <span>From batch</span>
            <select value={batchId} onChange={(e) => setBatchId(e.target.value)}>
              <option value="">Oldest first</option>
              {batches.data?.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.batchNo || "No batch no."} · {b.expiresOn ?? "no expiry"} · {qty(b.quantity, unit)}
                </option>
              ))}
            </select>
          </label>
        )}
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
  locked,
  onClose,
}: {
  sid: string;
  item: InventoryItem;
  currency: string;
  /** Chain controls: head office sets prices for every store. */
  locked: boolean;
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
          <span>
            Store price ({currency}) — leave empty to use the {item.zonePrice != null ? "zone" : "catalog"} price{" "}
            {money(item.zonePrice ?? item.product.price, currency)}
          </span>
          <input inputMode="decimal" value={override} disabled={locked} onChange={(e) => setOverride(e.target.value)} autoFocus />
        </label>
        {locked && <p className="muted small">Head office sets prices for every store (chain controls).</p>}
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
                <span className="badge">{MOVEMENT_LABEL[m.reason] ?? m.reason}</span>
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

/** Writes off what is left of a batch as expired (or damaged, for batches that haven't expired). */
function useWriteOff(sid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: Batch) =>
      api.retail.adjustStock(sid, {
        productId: b.productId,
        change: -b.quantity,
        reason: b.status === "expired" ? "expired" : "damage",
        batchId: b.id,
        note: b.batchNo ? `Batch ${b.batchNo}` : undefined,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["batches", sid] });
      void qc.invalidateQueries({ queryKey: ["inventory", sid] });
    },
  });
}

const confirmWriteOff = (b: Batch) =>
  confirm(`Write off ${qty(b.quantity)} of ${b.productName}${b.batchNo ? ` (batch ${b.batchNo})` : ""}? This removes it from stock.`);

const statusBadge = (b: Batch) =>
  b.status === "expired" ? "danger" : b.status === "near_expiry" ? "warn" : "ok";

function BatchesDialog({ sid, item, currency, onClose }: { sid: string; item: InventoryItem; currency: string; onClose: () => void }) {
  const list = useQuery({
    queryKey: ["batches", sid, item.product.id],
    queryFn: () => api.retail.batches(sid, { productId: item.product.id }),
  });
  const writeOff = useWriteOff(sid);
  return (
    <Modal title={`Batches — ${item.product.name}`} onClose={onClose} wide>
      <ErrorBanner error={list.error ?? writeOff.error} />
      {list.isLoading && <p className="muted">Loading…</p>}
      <table className="table compact">
        <thead>
          <tr>
            <th>Batch</th>
            <th>Expires</th>
            <th className="num">Quantity</th>
            <th className="num">Value at cost</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.data?.map((b) => (
            <tr key={b.id}>
              <td className="mono">{b.batchNo || "—"}</td>
              <td>
                {b.expiresOn ?? "—"}
                {b.status !== "ok" && <span className={`badge small ${statusBadge(b)}`}>{daysLeftText(b.daysLeft)}</span>}
              </td>
              <td className="num">{qty(b.quantity, item.product.unit)}</td>
              <td className="num">{money(b.value, currency)}</td>
              <td className="actions">
                <button
                  className="small danger"
                  disabled={writeOff.isPending || b.quantity <= 0}
                  onClick={() => confirmWriteOff(b) && writeOff.mutate(b)}
                >
                  Write off
                </button>
              </td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={5} className="empty">
                No batches in stock.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </Modal>
  );
}

/** Batches near their expiry (expired included) or expired, with their value and a write-off per batch. */
function ExpiryReport({ sid, timezone, currency }: { sid: string; timezone: string; currency: string }) {
  const [status, setStatus] = useState<"near_expiry" | "expired">("near_expiry");
  const list = useQuery({ queryKey: ["batches", sid, "report", status], queryFn: () => api.retail.batches(sid, { status }) });
  const writeOff = useWriteOff(sid);
  const total = list.data?.reduce((s, b) => s + b.value, 0) ?? 0;
  return (
    <>
      <div className="filters">
        <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="near_expiry">Near expiry and expired</option>
          <option value="expired">Expired only</option>
        </select>
        <span className="muted">
          {list.data?.length ?? 0} batches · {money(total, currency)} at cost · as of {dateTime(new Date().toISOString(), timezone)}
        </span>
      </div>
      <ErrorBanner error={list.error ?? writeOff.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Product</th>
            <th>Batch</th>
            <th>Expires</th>
            <th>Status</th>
            <th className="num">Quantity</th>
            <th className="num">Value at cost</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.data?.map((b) => (
            <tr key={b.id}>
              <td className="strong">{b.productName}</td>
              <td className="mono">{b.batchNo || "—"}</td>
              <td>{b.expiresOn ?? "—"}</td>
              <td>
                <span className={`badge ${statusBadge(b)}`}>{daysLeftText(b.daysLeft)}</span>
              </td>
              <td className="num">{qty(b.quantity)}</td>
              <td className="num">{money(b.value, currency)}</td>
              <td className="actions">
                <button
                  className="small danger"
                  disabled={writeOff.isPending || b.quantity <= 0}
                  onClick={() => confirmWriteOff(b) && writeOff.mutate(b)}
                >
                  Write off
                </button>
              </td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                {status === "expired" ? "No expired stock." : "Nothing is near its expiry."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}
