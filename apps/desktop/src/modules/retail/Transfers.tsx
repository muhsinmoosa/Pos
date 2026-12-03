import type { Product, Transfer } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime, money, qty } from "../../lib/format";
import { useSession } from "../../lib/session";
import { parseQty, ProductSearch, statusText } from "./backoffice";

/** Stock sent between the business's stores: in transit until the other store receives it. */
export function TransfersPage() {
  const { store } = useSession();
  const sid = store?.id ?? "";
  const [direction, setDirection] = useState<"in" | "out">("in");
  const [sending, setSending] = useState(false);
  const [view, setView] = useState<Transfer | null>(null);
  const list = useQuery({
    queryKey: ["transfers", sid, direction],
    queryFn: () => api.retail.transfers(sid, direction),
    enabled: !!sid,
  });

  if (!store) return <div className="empty">Select a store.</div>;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Transfers</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        <button className="primary" onClick={() => setSending(true)}>
          + Send stock
        </button>
      </div>
      <div className="filters">
        <div className="seg">
          <button className={direction === "in" ? "active" : ""} onClick={() => setDirection("in")}>
            Incoming
          </button>
          <button className={direction === "out" ? "active" : ""} onClick={() => setDirection("out")}>
            Sent
          </button>
        </div>
      </div>
      <ErrorBanner error={list.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Transfer</th>
            <th>{direction === "in" ? "From" : "To"}</th>
            <th>Status</th>
            <th>Sent</th>
            <th>Received</th>
            <th className="num">Lines</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((t) => (
            <tr key={t.id} className="clickable" onClick={() => setView(t)}>
              <td className="strong mono">{t.transferNo}</td>
              <td>{direction === "in" ? t.fromStore : t.toStore}</td>
              <td>
                <StatusBadge t={t} />
              </td>
              <td className="muted small">{dateTime(t.sentAt, store.timezone)}</td>
              <td className="muted small">{t.receivedAt ? dateTime(t.receivedAt, store.timezone) : "—"}</td>
              <td className="num">{t.lineCount}</td>
              <td className="muted">{t.note}</td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                {direction === "in" ? "No stock sent to this store." : "No stock sent from this store."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {sending && <SendDialog sid={sid} onClose={() => setSending(false)} onSent={(t) => (setSending(false), setDirection("out"), setView(t))} />}
      {view && <TransferDialog sid={sid} transfer={view} onClose={() => setView(null)} />}
    </div>
  );
}

function StatusBadge({ t }: { t: Transfer }) {
  const short = t.short;
  return (
    <>
      <span className={`badge ${t.status === "in_transit" ? "warn" : t.status === "received" ? "ok" : ""}`}>{statusText(t.status)}</span>
      {t.status === "received" && short && <span className="badge danger">discrepancy</span>}
    </>
  );
}

/** Other stores of this business: the core list when the caller may read it, else the stores they belong to. */
function useOtherStores() {
  const { store, stores, business } = useSession();
  const bid = business?.id ?? "";
  const all = useQuery({ queryKey: ["stores", bid], queryFn: () => api.stores(bid), enabled: !!bid, retry: false });
  const list = all.data ?? stores.filter((s) => s.businessId === bid);
  return list.filter((s) => s.id !== store?.id);
}

function SendDialog({ sid, onClose, onSent }: { sid: string; onClose: () => void; onSent: (t: Transfer) => void }) {
  const { business } = useSession();
  const qc = useQueryClient();
  const others = useOtherStores();
  const [to, setTo] = useState("");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<{ product: Product; text: string }[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const add = (p: Product) =>
    setLines((ls) => (ls.some((l) => l.product.id === p.id) ? ls : [...ls, { product: p, text: "1" }]));
  const send = useMutation({
    mutationFn: (input: Parameters<typeof api.retail.sendTransfer>[1]) => api.retail.sendTransfer(sid, input),
    onSuccess: (t) => {
      void qc.invalidateQueries({ queryKey: ["transfers", sid] });
      void qc.invalidateQueries({ queryKey: ["inventory", sid] });
      onSent(t);
    },
  });
  const submit = () => {
    if (!to) return setErr("Choose the store to send to.");
    if (!lines.length) return setErr("Add the products to send.");
    const out = lines.map((l) => ({ productId: l.product.id, quantity: parseQty(l.text, l.product.unit) }));
    if (out.some((l) => !Number.isFinite(l.quantity) || l.quantity <= 0)) return setErr("Enter a quantity above 0 for every line.");
    setErr(null);
    send.mutate({ toStoreId: to, note: note.trim() || undefined, lines: out });
  };
  return (
    <Modal
      title="Send stock to another store"
      onClose={onClose}
      wide
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={send.isPending} onClick={submit}>
            Send
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label className="field">
          <span>To store</span>
          <select value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Choose…</option>
            {others.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Note</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Driver, vehicle…" />
        </label>
      </div>
      {others.length === 0 && <div className="banner">This business has no other store to send to.</div>}
      {business && <ProductSearch bid={business.id} onPick={add} autoFocus />}
      <table className="table compact" style={{ marginTop: 12 }}>
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Quantity</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={l.product.id}>
              <td className="strong">{l.product.name}</td>
              <td className="num">
                <input
                  className="qty-input"
                  style={{ width: 100, textAlign: "right" }}
                  inputMode="decimal"
                  value={l.text}
                  onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                />{" "}
                {l.product.unit !== "each" && l.product.unit}
              </td>
              <td className="actions">
                <button className="small danger" onClick={() => setLines(lines.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </td>
            </tr>
          ))}
          {lines.length === 0 && (
            <tr>
              <td colSpan={3} className="empty">
                Search or scan the products to send.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {err && <div className="banner error">{err}</div>}
      <ErrorBanner error={send.error} />
    </Modal>
  );
}

/** A transfer: receiving store enters what arrived; the sender may cancel it while it's in transit. */
function TransferDialog({ sid, transfer, onClose }: { sid: string; transfer: Transfer; onClose: () => void }) {
  const { store, currency } = useSession();
  const qc = useQueryClient();
  const t = useQuery({ queryKey: ["transfers", sid, "one", transfer.id], queryFn: () => api.retail.transfer(sid, transfer.id), initialData: transfer }).data;
  const incoming = t.toStoreId === sid;
  const canReceive = incoming && t.status === "in_transit";
  // Edits only; a line nobody touched arrived in full. (The list row has no lines, so this can't start from them.)
  const [edited, setArrived] = useState<Record<string, string>>({});
  const arrived: Record<string, string> = Object.fromEntries(t.lines.map((l) => [l.productId, edited[l.productId] ?? String(l.sent)]));
  const done = (r: Transfer) => {
    qc.setQueryData(["transfers", sid, "one", r.id], r);
    void qc.invalidateQueries({ queryKey: ["transfers", sid] });
    void qc.invalidateQueries({ queryKey: ["inventory", sid] });
  };
  const receive = useMutation({
    mutationFn: (lines: { productId: string; quantity: number }[]) => api.retail.receiveTransfer(sid, t.id, lines),
    onSuccess: done,
  });
  const cancel = useMutation({ mutationFn: () => api.retail.cancelTransfer(sid, t.id), onSuccess: done });
  const [err, setErr] = useState<string | null>(null);
  const submit = () => {
    const lines = t.lines.map((l) => ({ productId: l.productId, quantity: parseQty(arrived[l.productId] ?? "", l.unit) }));
    if (lines.some((l) => !Number.isFinite(l.quantity) || l.quantity < 0)) return setErr("Enter what arrived for every line (0 if nothing).");
    setErr(null);
    receive.mutate(lines);
  };
  const value = t.lines.reduce((s, l) => s + Math.round(l.sent * l.unitCost), 0);
  return (
    <Modal
      title={`Transfer ${t.transferNo}`}
      onClose={onClose}
      wide
      footer={
        <>
          {t.status === "in_transit" && t.fromStoreId === sid && (
            <button
              className="danger"
              disabled={cancel.isPending}
              onClick={() => confirm("Cancel this transfer? The stock goes back to the sending store.") && cancel.mutate()}
            >
              Cancel transfer
            </button>
          )}
          <div className="spacer" />
          <button onClick={onClose}>Close</button>
          {canReceive && (
            <button className="primary" disabled={receive.isPending} onClick={submit}>
              Receive
            </button>
          )}
        </>
      }
    >
      <dl className="kv">
        <dt>From</dt>
        <dd>{t.fromStore}</dd>
        <dt>To</dt>
        <dd>{t.toStore}</dd>
        <dt>Status</dt>
        <dd>
          <StatusBadge t={t} />
        </dd>
        <dt>Sent</dt>
        <dd>{dateTime(t.sentAt, store?.timezone)}</dd>
        {t.receivedAt && (
          <>
            <dt>Received</dt>
            <dd>{dateTime(t.receivedAt, store?.timezone)}</dd>
          </>
        )}
        <dt>Value at cost</dt>
        <dd>{money(value, currency)}</dd>
        {t.note && (
          <>
            <dt>Note</dt>
            <dd>{t.note}</dd>
          </>
        )}
      </dl>
      {canReceive && <p className="muted small">Check what arrived and correct any quantity that is short.</p>}
      <table className="table compact" style={{ marginTop: 12 }}>
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Sent</th>
            <th className="num">Received</th>
            <th className="num">Short</th>
          </tr>
        </thead>
        <tbody>
          {t.lines.map((l) => (
            <tr key={l.productId}>
              <td className="strong">{l.name}</td>
              <td className="num">{qty(l.sent, l.unit)}</td>
              <td className="num">
                {canReceive ? (
                  <input
                    className="qty-input"
                    style={{ width: 100, textAlign: "right" }}
                    inputMode="decimal"
                    value={arrived[l.productId] ?? ""}
                    onChange={(e) => setArrived({ ...edited, [l.productId]: e.target.value })}
                  />
                ) : l.received != null ? (
                  qty(l.received, l.unit)
                ) : (
                  "—"
                )}
              </td>
              <td className={`num strong ${l.discrepancy !== 0 || (canReceive && parseQty(arrived[l.productId] ?? "", l.unit) !== l.sent) ? "error-text" : ""}`}>
                {canReceive ? qty(l.sent - (parseQty(arrived[l.productId] ?? "", l.unit) || 0), l.unit) : l.received != null ? qty(l.discrepancy, l.unit) : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {err && <div className="banner error">{err}</div>}
      <ErrorBanner error={receive.error ?? cancel.error} />
    </Modal>
  );
}
