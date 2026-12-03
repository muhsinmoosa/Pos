import type { Indent, IndentStatus, KitchenTransfer } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime, qty, roundQty } from "../../lib/format";
import { NoOutlet, useOutlet } from "./common";
import { IngredientSelect, posQty } from "./menuForm";

const indentLabel: Record<IndentStatus, string> = {
  requested: "Requested",
  approved: "Approved",
  rejected: "Rejected",
  dispatched: "On its way",
  received: "Received",
  cancelled: "Cancelled",
};
const indentTone: Record<IndentStatus, string> = { requested: "warn", approved: "", rejected: "danger", dispatched: "warn", received: "ok", cancelled: "danger" };

type Tab = "indents" | "receive" | "kitchen" | "dispatched";

/**
 * Central kitchen. Any outlet raises indents to a central kitchen of the business and receives what it dispatches
 * (stock goes up; a different quantity is noted and audited). An outlet marked as a central kitchen (Outlet
 * settings) also reviews the indents it gets, makes prep items (a production entry) and dispatches them (its stock
 * goes down). Cost moves with the stock at the ingredient's cost.
 */
export function CentralKitchenPage() {
  const { store, sid } = useOutlet();
  const settings = useQuery({ queryKey: ["restaurant", "settings", sid], queryFn: () => api.restaurant.settings(sid), enabled: !!sid });
  const isKitchen = !!settings.data?.centralKitchen;
  // The tab picked at this outlet; a central kitchen opens on the indents it gets.
  const [picked, setPicked] = useState<{ sid: string; tab: Tab } | null>(null);
  const [newIndent, setNewIndent] = useState(false);
  if (!store) return <NoOutlet />;
  const tabs: { id: Tab; label: string }[] = [
    { id: "indents", label: "My indents" },
    { id: "receive", label: "Receive" },
  ];
  if (isKitchen) tabs.push({ id: "kitchen", label: "Indents to this kitchen" }, { id: "dispatched", label: "Dispatched" });
  const tab = picked?.sid === sid && tabs.some((t) => t.id === picked.tab) ? picked.tab : isKitchen ? "kitchen" : "indents";
  const setTab = (t: Tab) => setPicked({ sid, tab: t });
  return (
    <div className="page">
      <div className="page-head">
        <h1>Central kitchen</h1>
        <span className="muted">
          {store.name}
          {isKitchen && " · central kitchen"}
        </span>
        <div className="spacer" />
        <button className="primary" onClick={() => setNewIndent(true)}>
          New indent
        </button>
      </div>
      <div className="seg" style={{ marginBottom: 12 }}>
        {tabs.map((t) => (
          <button key={t.id} className={tab === t.id ? "active" : ""} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === "indents" && <IndentList direction="outgoing" />}
      {tab === "receive" && <TransferList direction="incoming" />}
      {tab === "kitchen" && <IndentList direction="incoming" />}
      {tab === "dispatched" && <TransferList direction="outgoing" />}
      {newIndent && <NewIndentDialog onClose={() => setNewIndent(false)} />}
    </div>
  );
}

function IndentList({ direction }: { direction: "outgoing" | "incoming" }) {
  const { sid, tz } = useOutlet();
  const qc = useQueryClient();
  const [open, setOpen] = useState<Indent | null>(null);
  const list = useQuery({
    queryKey: ["restaurant", "indents", sid, direction],
    queryFn: () => api.restaurant.indents(sid, { direction }),
    enabled: !!sid,
    refetchInterval: 30_000,
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api.restaurant.cancelIndent(sid, id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["restaurant", "indents", sid] }),
  });
  return (
    <>
      <ErrorBanner error={list.error ?? cancel.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Indent</th>
            <th>{direction === "outgoing" ? "Kitchen" : "From outlet"}</th>
            <th>Needed by</th>
            <th>Items</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.data?.map((i) => (
            <tr key={i.id} className="clickable" onClick={() => setOpen(i)} data-testid="indent-row">
              <td className="strong">
                {i.indentNo}
                <div className="muted small">{dateTime(i.createdAt, tz)}</div>
              </td>
              <td>{direction === "outgoing" ? i.kitchen.name : i.store.name}</td>
              <td>{i.neededBy ?? "—"}</td>
              <td className="small">{i.lines.map((l) => `${l.name} ${qty(l.approved ?? l.requested, l.unit)}`).join(", ")}</td>
              <td>
                <span className={`badge ${indentTone[i.status]}`}>{indentLabel[i.status]}</span>
                {i.reply && <div className="muted small">{i.reply}</div>}
              </td>
              <td className="actions" onClick={(e) => e.stopPropagation()}>
                {direction === "outgoing" && (i.status === "requested" || i.status === "approved") && (
                  <button className="small" disabled={cancel.isPending} onClick={() => cancel.mutate(i.id)}>
                    Withdraw
                  </button>
                )}
              </td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No indents.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {open && direction === "incoming" && <ReviewDialog indent={open} onClose={() => setOpen(null)} />}
      {open && direction === "outgoing" && (
        <Modal title={open.indentNo} onClose={() => setOpen(null)}>
          <IndentLines indent={open} />
          {open.note && <p className="muted">{open.note}</p>}
        </Modal>
      )}
    </>
  );
}

function IndentLines({ indent }: { indent: Indent }) {
  return (
    <table className="table compact">
      <thead>
        <tr>
          <th>Item</th>
          <th className="num">Asked</th>
          <th className="num">Approved</th>
        </tr>
      </thead>
      <tbody>
        {indent.lines.map((l) => (
          <tr key={l.ingredientId}>
            <td>{l.name}</td>
            <td className="num">{qty(l.requested, l.unit)}</td>
            <td className="num">{l.approved === null ? "—" : qty(l.approved, l.unit)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The kitchen's view of an indent: approve with quantities or reject; make prep items; dispatch once approved. */
function ReviewDialog({ indent, onClose }: { indent: Indent; onClose: () => void }) {
  const { sid } = useOutlet();
  const qc = useQueryClient();
  const [cur, setCur] = useState(indent);
  const [qtys, setQtys] = useState<Record<string, string>>(() =>
    Object.fromEntries(indent.lines.map((l) => [l.ingredientId, String(l.approved ?? l.requested)])),
  );
  const [reply, setReply] = useState("");
  const refresh = (i: Indent) => {
    setCur(i);
    void qc.invalidateQueries({ queryKey: ["restaurant", "indents", sid] });
  };
  const review = useMutation({
    mutationFn: (approve: boolean) =>
      api.restaurant.reviewIndent(sid, cur.id, {
        approve,
        reply: reply.trim() || undefined,
        lines: approve ? cur.lines.map((l) => ({ ingredientId: l.ingredientId, quantity: Number(qtys[l.ingredientId] || 0) })) : undefined,
      }),
    onSuccess: refresh,
  });
  const produce = useMutation({
    mutationFn: (p: { ingredientId: string; quantity: number }) => api.restaurant.produce(sid, { ...p, note: cur.indentNo }),
    onSuccess: () => api.restaurant.indent(sid, cur.id).then(refresh),
  });
  const dispatch = useMutation({
    mutationFn: () => api.restaurant.dispatch(sid, { indentId: cur.id }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["restaurant", "kitchen-transfers", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "indents", sid] });
      onClose();
    },
  });
  const badQty = cur.lines.some((l) => {
    const v = Number(qtys[l.ingredientId] || 0);
    return !Number.isFinite(v) || v < 0;
  });
  return (
    <Modal
      title={`${cur.indentNo} · ${cur.store.name}`}
      onClose={onClose}
      wide
      footer={
        <>
          {cur.status === "requested" && (
            <>
              <button className="danger" disabled={!reply.trim() || review.isPending} onClick={() => review.mutate(false)}>
                Reject
              </button>
              <button className="primary" disabled={badQty || review.isPending} onClick={() => review.mutate(true)} data-testid="indent-approve">
                Approve
              </button>
            </>
          )}
          {cur.status === "approved" && (
            <button className="primary" disabled={dispatch.isPending} onClick={() => dispatch.mutate()} data-testid="indent-dispatch">
              {dispatch.isPending ? "Dispatching…" : "Dispatch"}
            </button>
          )}
        </>
      }
    >
      {cur.neededBy && <p className="muted">Needed by {cur.neededBy}</p>}
      {cur.note && <p>{cur.note}</p>}
      <table className="table compact">
        <thead>
          <tr>
            <th>Item</th>
            <th className="num">Asked</th>
            <th className="num">In this kitchen</th>
            <th className="num">{cur.status === "requested" ? "Send" : "Approved"}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {cur.lines.map((l) => {
            const send = l.approved ?? l.requested;
            const short = roundQty(send - l.kitchenStock);
            return (
              <tr key={l.ingredientId}>
                <td>
                  {l.name}
                  {l.prep && <span className="muted small"> · prep</span>}
                </td>
                <td className="num">{qty(l.requested, l.unit)}</td>
                <td className={`num${short > 0 ? " warn-text" : ""}`}>{qty(l.kitchenStock, l.unit)}</td>
                <td className="num">
                  {cur.status === "requested" ? (
                    <input
                      className="qty-input"
                      inputMode="decimal"
                      value={qtys[l.ingredientId] ?? ""}
                      onChange={(e) => setQtys({ ...qtys, [l.ingredientId]: e.target.value })}
                      aria-label={`Send ${l.name}`}
                    />
                  ) : (
                    qty(send, l.unit)
                  )}
                </td>
                <td>
                  {l.prep && short > 0 && (cur.status === "requested" || cur.status === "approved") && (
                    <button className="small" disabled={produce.isPending} onClick={() => produce.mutate({ ingredientId: l.ingredientId, quantity: short })}>
                      Make {qty(short, l.unit)}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {cur.status === "requested" && (
        <label className="field">
          <span>Note to the outlet (required to reject)</span>
          <input value={reply} onChange={(e) => setReply(e.target.value)} maxLength={300} />
        </label>
      )}
      <ErrorBanner error={review.error ?? produce.error ?? dispatch.error} />
    </Modal>
  );
}

function NewIndentDialog({ onClose }: { onClose: () => void }) {
  const { sid } = useOutlet();
  const qc = useQueryClient();
  const kitchens = useQuery({ queryKey: ["restaurant", "kitchens", sid], queryFn: () => api.restaurant.kitchens(sid), enabled: !!sid });
  const stock = useQuery({ queryKey: ["restaurant", "stock", sid, false], queryFn: () => api.restaurant.stock(sid), enabled: !!sid });
  const [kitchenId, setKitchenId] = useState("");
  const [neededBy, setNeededBy] = useState("");
  const [note, setNote] = useState("");
  const [rows, setRows] = useState<{ ingredientId: string; quantity: string }[]>([{ ingredientId: "", quantity: "" }]);
  const ingredients = (stock.data ?? []).map((l) => l.ingredient);
  const kitchen = kitchenId || kitchens.data?.[0]?.id || "";
  const lines = rows.map((r) => ({ ingredientId: r.ingredientId, quantity: posQty(r.quantity) }));
  const valid = !!kitchen && lines.length > 0 && lines.every((l) => l.ingredientId && Number.isFinite(l.quantity));
  const create = useMutation({
    mutationFn: () => api.restaurant.createIndent(sid, { kitchenId: kitchen, neededBy: neededBy || undefined, note: note.trim() || undefined, lines }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["restaurant", "indents", sid] });
      onClose();
    },
  });
  const set = (i: number, p: Partial<{ ingredientId: string; quantity: string }>) => setRows((cur) => cur.map((x, j) => (j === i ? { ...x, ...p } : x)));
  return (
    <Modal
      title="New indent"
      onClose={onClose}
      wide
      footer={
        <button className="primary" disabled={!valid || create.isPending} onClick={() => create.mutate()} data-testid="indent-send">
          Send to the kitchen
        </button>
      }
    >
      {kitchens.data?.length === 0 ? (
        <p className="warn-text">No central kitchen yet: mark an outlet as one in its Outlet settings.</p>
      ) : (
        <div className="grid2">
          <label className="field">
            <span>Central kitchen</span>
            <select value={kitchen} onChange={(e) => setKitchenId(e.target.value)}>
              {kitchens.data?.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Needed by</span>
            <input type="date" value={neededBy} onChange={(e) => setNeededBy(e.target.value)} />
          </label>
        </div>
      )}
      <table className="table compact">
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>
                <IngredientSelect ingredients={ingredients} value={r.ingredientId} taken={rows.map((x) => x.ingredientId)} onChange={(id) => set(i, { ingredientId: id })} />
              </td>
              <td className="num">
                <input className="qty-input" inputMode="decimal" value={r.quantity} onChange={(e) => set(i, { quantity: e.target.value })} aria-label="Quantity" />{" "}
                <span className="muted small">{ingredients.find((g) => g.id === r.ingredientId)?.unit}</span>
              </td>
              <td>
                <button type="button" className="icon-btn" onClick={() => setRows((cur) => cur.filter((_, j) => j !== i))} aria-label="Remove line">
                  ×
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="small" disabled={rows.length >= 200} onClick={() => setRows((cur) => [...cur, { ingredientId: "", quantity: "" }])}>
        + Item
      </button>
      <label className="field">
        <span>Note</span>
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
      </label>
      <ErrorBanner error={create.error} />
    </Modal>
  );
}

function TransferList({ direction }: { direction: "outgoing" | "incoming" }) {
  const { sid, tz, m } = useOutlet();
  const [open, setOpen] = useState<KitchenTransfer | null>(null);
  const list = useQuery({
    queryKey: ["restaurant", "kitchen-transfers", sid, direction],
    queryFn: () => api.restaurant.kitchenTransfers(sid, { direction }),
    enabled: !!sid,
    refetchInterval: 30_000,
  });
  return (
    <>
      <ErrorBanner error={list.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Transfer</th>
            <th>{direction === "incoming" ? "From" : "To"}</th>
            <th>Indent</th>
            <th className="num">Value</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((t) => (
            <tr key={t.id} className="clickable" onClick={() => setOpen(t)} data-testid="transfer-row">
              <td className="strong">
                {t.transferNo}
                <div className="muted small">{dateTime(t.createdAt, tz)}</div>
              </td>
              <td>{direction === "incoming" ? t.from.name : t.to.name}</td>
              <td>{t.indentNo || "—"}</td>
              <td className="num">
                {m(t.value)}
                {t.status === "received" && t.receivedValue !== t.value && <div className="warn-text small">arrived {m(t.receivedValue)}</div>}
              </td>
              <td>
                <span className={`badge ${t.status === "received" ? (t.discrepancy ? "warn" : "ok") : "warn"}`}>
                  {t.status === "received" ? (t.discrepancy ? "Received, short" : "Received") : "On its way"}
                </span>
              </td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={5} className="empty">
                Nothing {direction === "incoming" ? "to receive" : "dispatched"}.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {open && <TransferDialog transfer={open} canReceive={direction === "incoming"} onClose={() => setOpen(null)} />}
    </>
  );
}

/** A transfer; at the receiving outlet, what arrived (prefilled with what was sent) and a note per line. */
function TransferDialog({ transfer: t, canReceive, onClose }: { transfer: KitchenTransfer; canReceive: boolean; onClose: () => void }) {
  const { sid, m } = useOutlet();
  const qc = useQueryClient();
  const receiving = canReceive && t.status === "dispatched";
  const [got, setGot] = useState<Record<string, string>>(() => Object.fromEntries(t.lines.map((l) => [l.ingredientId, String(l.received ?? l.sent)])));
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const bad = t.lines.some((l) => {
    const v = Number(got[l.ingredientId]);
    return got[l.ingredientId] === "" || !Number.isFinite(v) || v < 0;
  });
  const receive = useMutation({
    mutationFn: () =>
      api.restaurant.receiveTransfer(sid, t.id, {
        note: note.trim() || undefined,
        lines: t.lines.map((l) => ({ ingredientId: l.ingredientId, quantity: Number(got[l.ingredientId]), note: notes[l.ingredientId]?.trim() || undefined })),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["restaurant", "kitchen-transfers", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "stock", sid] });
      onClose();
    },
  });
  return (
    <Modal
      title={`${t.transferNo} · ${t.from.name} → ${t.to.name}`}
      onClose={onClose}
      wide
      footer={
        receiving ? (
          <button className="primary" disabled={bad || receive.isPending} onClick={() => receive.mutate()} data-testid="transfer-receive">
            Receive into stock
          </button>
        ) : undefined
      }
    >
      {t.note && <p className="muted">{t.note}</p>}
      <table className="table compact">
        <thead>
          <tr>
            <th>Item</th>
            <th className="num">Sent</th>
            <th className="num">Arrived</th>
            <th className="num">Value</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {t.lines.map((l) => (
            <tr key={l.ingredientId}>
              <td>{l.name}</td>
              <td className="num">{qty(l.sent, l.unit)}</td>
              <td className="num">
                {receiving ? (
                  <input
                    className="qty-input"
                    inputMode="decimal"
                    value={got[l.ingredientId] ?? ""}
                    onChange={(e) => setGot({ ...got, [l.ingredientId]: e.target.value })}
                    aria-label={`Arrived ${l.name}`}
                  />
                ) : l.received === null ? (
                  "—"
                ) : (
                  <span className={l.received !== l.sent ? "warn-text" : ""}>{qty(l.received, l.unit)}</span>
                )}
              </td>
              <td className="num">{m(l.value)}</td>
              <td>
                {receiving ? (
                  <input value={notes[l.ingredientId] ?? ""} onChange={(e) => setNotes({ ...notes, [l.ingredientId]: e.target.value })} maxLength={200} placeholder="If different" />
                ) : (
                  <span className="muted small">{l.note}</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {receiving && (
        <label className="field">
          <span>Note</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
        </label>
      )}
      {t.receiveNote && <p className="muted">{t.receiveNote}</p>}
      <ErrorBanner error={receive.error} />
    </Modal>
  );
}
