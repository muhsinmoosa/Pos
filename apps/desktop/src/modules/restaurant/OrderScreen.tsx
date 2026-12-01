import type { MenuItem, OrderLine, RestaurantOrder } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api, errorMessage } from "../../lib/api";
import { dateTime, qty, roundQty } from "../../lib/format";
import { readJSON, writeJSON } from "../../lib/storage";
import {
  FoodDot,
  kotLabel,
  kotTone,
  NoOutlet,
  orderPlace,
  OrderStatusBadge,
  PlatformBadge,
  typeLabel,
  useOutlet,
} from "./common";
import { BillModal, BillView, MoveTableModal, PayModal, PrintBillButton, ReasonModal } from "./dialogs";
import { printKOTs } from "./print";

const PRINT_KOT_KEY = "pos.restaurant.printKot";
const NOTES = ["Less spicy", "Extra spicy", "No onion", "No garlic", "Jain", "Parcel"];

/** Active dishes of the outlet with price and availability (refreshed every minute and after each KOT). */
export function useMenu(sid: string) {
  return useQuery({
    queryKey: ["restaurant", "menu", sid],
    queryFn: () => api.restaurant.menu(sid),
    enabled: !!sid,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export function useCategories(bid: string) {
  return useQuery({
    queryKey: ["restaurant", "categories", bid],
    queryFn: () => api.restaurant.categories(bid),
    enabled: !!bid,
    staleTime: 5 * 60_000,
  });
}

/** Search the menu by short code (prefix) or name (words). */
function searchMenu(items: MenuItem[], q: string): MenuItem[] {
  const s = q.trim().toLowerCase();
  if (!s) return items;
  const words = s.split(/\s+/);
  const scored = items
    .map((it) => {
      const code = it.shortCode.toLowerCase();
      const name = it.name.toLowerCase();
      const score = code === s ? 0 : code.startsWith(s) ? 1 : words.every((w) => name.includes(w)) ? (name.startsWith(s) ? 2 : 3) : -1;
      return { it, score };
    })
    .filter((x) => x.score >= 0);
  scored.sort((a, b) => a.score - b.score || Number(!b.it.outlet?.available) - Number(!a.it.outlet?.available));
  return scored.map((x) => x.it);
}

function Availability({ item }: { item: MenuItem }) {
  const o = item.outlet;
  if (!o) return null;
  if (!o.enabled) return <span className="badge danger small">Off today</span>;
  if (!o.available) return <span className="badge danger small">Sold out</span>;
  if (o.portionsLeft != null && o.portionsLeft <= 10) return <span className="badge warn small">{o.portionsLeft} left</span>;
  return null;
}

/**
 * The order screen (POS style): menu on the left (categories, search, short codes like "CB" or "2*CB" + Enter), the
 * order on the right: lines to send, then each KOT sent. F8 sends the KOT, F9 bills.
 */
export function OrderScreenPage() {
  const { oid = "" } = useParams();
  const { sid, bid, store, m, perm } = useOutlet();
  const qc = useQueryClient();
  const nav = useNavigate();
  const key = useMemo(() => ["restaurant", "order", sid, oid], [sid, oid]);
  const order = useQuery({ queryKey: key, queryFn: () => api.restaurant.order(sid, oid), enabled: !!sid && !!oid, refetchInterval: 10_000 });
  const menu = useMenu(sid);
  const cats = useCategories(bid);
  const [query, setQuery] = useState("");
  const [cat, setCat] = useState<string>("all");
  const [hi, setHi] = useState(0);
  const [flash, setFlash] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<null | "bill" | "pay" | "move" | "cancel">(null);
  const [noteLine, setNoteLine] = useState<OrderLine | null>(null);
  const [voidLine, setVoidLine] = useState<OrderLine | null>(null);
  const [lastKots, setLastKots] = useState<RestaurantOrder["kots"]>([]);
  const [autoPrint, setAutoPrint] = useState(() => readJSON<boolean>(PRINT_KOT_KEY, false));
  const searchRef = useRef<HTMLInputElement>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const o = order.data;
  const readOnly = !o || o.status === "paid" || o.status === "cancelled" || o.type === "online" || !perm.take;
  const editable = !!o && o.status === "open" && !readOnly;

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 2500);
    return () => clearTimeout(t);
  }, [flash]);

  const focusSearch = useCallback(() => requestAnimationFrame(() => searchRef.current?.focus()), []);

  const items = menu.data ?? [];
  const byCode = useMemo(() => new Map(items.filter((i) => i.shortCode).map((i) => [i.shortCode.toLowerCase(), i])), [items]);
  const catList = useMemo(() => {
    const used = new Set(items.map((i) => i.categoryId ?? ""));
    const list = (cats.data ?? []).filter((c) => used.has(c.id)).map((c) => ({ id: c.id, name: c.name }));
    if (used.has("")) list.push({ id: "", name: "Other" });
    return list;
  }, [items, cats.data]);
  const shown = useMemo(() => {
    const base = query.trim() ? searchMenu(items, query.replace(/^\d+(?:\.\d+)?\s*\*\s*/, "")) : items;
    return cat === "all" || query.trim() ? base : base.filter((i) => (i.categoryId ?? "") === cat);
  }, [items, query, cat]);
  useEffect(() => setHi(0), [query, cat]);

  const setOrder = useCallback(
    (next: RestaurantOrder) => {
      qc.setQueryData(key, next);
      void qc.invalidateQueries({ queryKey: ["restaurant", "floor", sid] });
    },
    [qc, key, sid],
  );

  /** Runs server calls one after another (fast typing never races); the answer replaces the order. */
  const run = useCallback(
    (fn: () => Promise<RestaurantOrder | void>, ok?: string) => {
      const p = queue.current.then(async () => {
        setBusy(true);
        try {
          const next = await fn();
          if (next) setOrder(next);
          if (ok) setFlash({ kind: "ok", text: ok });
          return next;
        } catch (e) {
          setFlash({ kind: "error", text: errorMessage(e) });
          void order.refetch();
          return undefined;
        } finally {
          setBusy(false);
        }
      });
      queue.current = p.catch(() => undefined);
      return p;
    },
    [setOrder, order],
  );

  const current = () => qc.getQueryData<RestaurantOrder>(key);

  /** Sets an unsent line to a new quantity/note: the new line is added first, then the old one voided. */
  const replaceLine = (line: OrderLine, quantity: number, note: string) =>
    run(async () => {
      if (quantity <= 0) return api.restaurant.voidLine(sid, oid, line.id);
      if (!line.itemId) return;
      await api.restaurant.addLines(sid, oid, [{ itemId: line.itemId, quantity, note }]);
      return api.restaurant.voidLine(sid, oid, line.id);
    });

  const add = (item: MenuItem, quantity = 1) => {
    if (!editable) return;
    if (item.outlet && !item.outlet.available) {
      setFlash({ kind: "error", text: `${item.name} is ${item.outlet.enabled ? "sold out" : "switched off today"}` });
      return;
    }
    setQuery("");
    focusSearch();
    void run(async () => {
      const cur = current();
      const same = cur?.lines.find((l) => !l.kotId && !l.voided && l.itemId === item.id && !l.note);
      if (same) {
        await api.restaurant.addLines(sid, oid, [{ itemId: item.id, quantity: roundQty(same.quantity + quantity) }]);
        return api.restaurant.voidLine(sid, oid, same.id);
      }
      return api.restaurant.addLines(sid, oid, [{ itemId: item.id, quantity }]);
    }, `${quantity > 1 ? `${quantity} × ` : ""}${item.name}`);
  };

  const submitSearch = () => {
    const raw = query.trim();
    if (!raw) return;
    const mt = raw.match(/^(\d+(?:\.\d{1,3})?)\s*\*\s*(.+)$/);
    const n = mt ? Number(mt[1]) : 1;
    const code = (mt ? mt[2] : raw).trim();
    const exact = byCode.get(code.toLowerCase());
    const pick = exact ?? shown[Math.min(hi, shown.length - 1)];
    if (pick && n > 0) return add(pick, n);
    setFlash({ kind: "error", text: `No dish for “${code}”` });
    setQuery("");
  };

  const sendKOT = () => {
    const cur = current();
    if (!cur || !editable || busy) return;
    if (!cur.lines.some((l) => !l.kotId && !l.voided)) {
      setFlash({ kind: "error", text: "Nothing new to send" });
      return;
    }
    const before = new Set(cur.kots.map((k) => k.id));
    void run(async () => {
      const next = await api.restaurant.sendKOT(sid, oid);
      const fresh = next.kots.filter((k) => !before.has(k.id));
      setLastKots(fresh);
      void qc.invalidateQueries({ queryKey: ["restaurant", "menu", sid] }); // portions left changed
      if (autoPrint && fresh.length) printKOTs(next, fresh, store?.timezone).catch((e) => setFlash({ kind: "error", text: errorMessage(e) }));
      return next;
    }, "Sent to the kitchen");
  };

  const printLast = () => {
    if (!o) return;
    const list = lastKots.length ? lastKots : o.kots.slice(-1);
    if (!list.length) return setFlash({ kind: "error", text: "No tickets sent yet" });
    printKOTs(o, list, store?.timezone).catch((e) => setFlash({ kind: "error", text: errorMessage(e) }));
  };

  // F2 search, F8 send KOT, F9 bill, Esc clears the search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modal || noteLine || voidLine) return;
      if (e.key === "F2") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key === "F8") {
        e.preventDefault();
        sendKOT();
      } else if (e.key === "F9") {
        e.preventDefault();
        if (o && o.type !== "online" && (o.status === "open" || o.status === "billed")) setModal("bill");
      } else if (e.key === "Escape" && query) {
        e.preventDefault();
        setQuery("");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modal, noteLine, voidLine, sendKOT, o, query]);

  const served = useMutation({
    mutationFn: (kotId: string) => api.restaurant.setKOTStatus(sid, kotId, "served"),
    onSuccess: () => void order.refetch(),
    onError: (e) => setFlash({ kind: "error", text: errorMessage(e) }),
  });
  const reopen = useMutation({
    mutationFn: () => api.restaurant.reopen(sid, oid),
    onSuccess: setOrder,
    onError: (e) => setFlash({ kind: "error", text: errorMessage(e) }),
  });
  const cancel = useMutation({
    mutationFn: (reason: string) => api.restaurant.cancel(sid, oid, reason),
    onSuccess: (next) => {
      setOrder(next);
      setModal(null);
    },
  });
  const voidSent = useMutation({
    mutationFn: (v: { line: OrderLine; reason: string }) => api.restaurant.voidLine(sid, oid, v.line.id, v.reason),
    onSuccess: (next) => {
      setOrder(next);
      setVoidLine(null);
    },
  });

  if (!store) return <NoOutlet />;
  if (order.error && !o) return <div className="page"><ErrorBanner error={order.error} /></div>;
  if (!o) return <div className="empty">Loading order…</div>;

  const unsent = o.lines.filter((l) => !l.kotId && !l.voided);
  const kots = [...o.kots].sort((a, b) => a.number - b.number);
  const doneAndBack = () => nav(o.type === "dine_in" ? "/restaurant/floor" : "/restaurant/orders");

  return (
    <div className="register rs-order" data-testid="order-screen">
      <section className="register-left">
        <div className="row">
          <button onClick={() => nav(-1)} aria-label="Back">
            ‹ Back
          </button>
          <h1 className="grow">
            {orderPlace(o)} <span className="muted small">#{o.number}</span>
          </h1>
          {o.online && <PlatformBadge platform={o.channel} />}
          <OrderStatusBadge order={o} />
        </div>
        {readOnly ? (
          <div className="rs-closed">
            {o.status === "cancelled" && <div className="banner error">Cancelled{o.cancelReason && `: ${o.cancelReason}`}</div>}
            {o.type === "online" && o.status === "open" && <div className="banner">Online orders are handled on the Online orders board.</div>}
            <BillView order={o} />
            <div className="row" style={{ justifyContent: "center", marginTop: 12 }}>
              {o.status === "paid" && <PrintBillButton order={o} className="primary" label="Reprint bill" />}
            </div>
          </div>
        ) : (
          <>
            <div className="scan-bar">
              <input
                ref={searchRef}
                className="scan-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submitSearch();
                  } else if (e.key === "ArrowDown" || e.key === "ArrowRight") {
                    if (!query) return;
                    e.preventDefault();
                    setHi((h) => Math.min(h + 1, shown.length - 1));
                  } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
                    if (!query) return;
                    e.preventDefault();
                    setHi((h) => Math.max(h - 1, 0));
                  }
                }}
                placeholder={editable ? "Short code or dish name + Enter (F2)  ·  2*CB adds two" : "Reopen the bill to add dishes"}
                disabled={!editable}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                aria-label="Dish code or search"
                data-testid="dish-search"
              />
              <span className={`sync-dot ${busy ? "busy" : menu.error ? "bad" : ""}`} title={busy ? "Saving…" : "Saved"} />
            </div>
            {flash && <div className={`flash ${flash.kind}`}>{flash.text}</div>}
            <div className="seg cat-tabs">
              <button className={cat === "all" ? "active" : ""} onClick={() => setCat("all")}>
                All
              </button>
              {catList.map((c) => (
                <button key={c.id} className={cat === c.id ? "active" : ""} onClick={() => setCat(c.id)}>
                  {c.name}
                </button>
              ))}
            </div>
            <ErrorBanner error={menu.error} />
            <div className="dish-grid" data-testid="dish-grid">
              {shown.map((it, i) => (
                <button
                  key={it.id}
                  className={`dish-tile${query && i === hi ? " hi" : ""}`}
                  disabled={!editable || (it.outlet ? !it.outlet.available : false)}
                  onClick={() => add(it)}
                  data-testid="dish-tile"
                >
                  <div className="row between">
                    <span>
                      <FoodDot type={it.foodType} /> {it.shortCode && <span className="mono">{it.shortCode}</span>}
                    </span>
                    <Availability item={it} />
                  </div>
                  <div className="dish-name">{it.name}</div>
                  <div className="strong">{m(it.outlet?.price ?? it.price)}</div>
                </button>
              ))}
              {menu.data && shown.length === 0 && <div className="empty">No dishes{query ? ` for “${query}”` : ""}.</div>}
            </div>
          </>
        )}
      </section>

      <aside className="register-right rs-ticket">
        <div className="muted small">
          {o.orderNo} · {typeLabel[o.type]} · opened {dateTime(o.createdAt, store.timezone)}
          {o.waiterName && ` · ${o.waiterName}`}
          {o.covers ? ` · ${o.covers} pax` : ""}
        </div>
        {(o.customer.name || o.customer.phone || o.customer.address) && (
          <div className="small">
            {o.customer.name} {o.customer.phone && `· ${o.customer.phone}`}
            {o.customer.address && <div className="muted">{o.customer.address}</div>}
          </div>
        )}
        {o.note && <div className="banner small">📝 {o.note}</div>}

        <div className="ticket-lines">
          {editable && (
            <div className="kot-group unsent" data-testid="unsent-group">
              <div className="kot-head">
                <strong>To send</strong>
                <span className="muted small">{unsent.length ? `${unsent.length} item${unsent.length === 1 ? "" : "s"}` : "Add dishes from the menu"}</span>
              </div>
              {unsent.map((l) => (
                <div key={l.id} className="tline">
                  <div className="grow">
                    <div className="line-name">{l.name}</div>
                    {l.note && <div className="muted small">» {l.note}</div>}
                  </div>
                  <div className="qty-ctl">
                    <button className="qty-btn sm" disabled={busy} onClick={() => replaceLine(l, roundQty(l.quantity - 1), l.note)} aria-label="Less">
                      −
                    </button>
                    <span className="tqty">{qty(l.quantity)}</span>
                    <button className="qty-btn sm" disabled={busy} onClick={() => replaceLine(l, roundQty(l.quantity + 1), l.note)} aria-label="More">
                      +
                    </button>
                  </div>
                  <span className="num">{m(l.amount)}</span>
                  <button className="small" onClick={() => setNoteLine(l)} title="Note for the kitchen">
                    Note
                  </button>
                  <button className="icon-btn" onClick={() => void run(() => api.restaurant.voidLine(sid, oid, l.id))} aria-label="Remove">
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          {kots
            .slice()
            .reverse()
            .map((k) => {
              const lines = o.lines.filter((l) => l.kotId === k.id);
              return (
                <div key={k.id} className="kot-group" data-testid="kot-group">
                  <div className="kot-head">
                    <strong>KOT #{k.number}</strong>
                    <span className="muted small">{k.station}</span>
                    <span className={`badge small ${kotTone[k.status]}`}>{kotLabel[k.status]}</span>
                    <div className="spacer" />
                    {k.status === "ready" && perm.take && o.type !== "online" && (
                      <button className="small primary" disabled={served.isPending} onClick={() => served.mutate(k.id)}>
                        Served
                      </button>
                    )}
                  </div>
                  {lines.map((l) => (
                    <div key={l.id} className={`tline${l.voided ? " voided" : ""}`}>
                      <span className="tqty">{qty(l.quantity)}</span>
                      <div className="grow">
                        <div>{l.name}</div>
                        {l.note && <div className="muted small">» {l.note}</div>}
                        {l.voided && l.voidReason && <div className="error-text small">Void: {l.voidReason}</div>}
                      </div>
                      <span className="num">{m(l.amount)}</span>
                      {editable && perm.void && !l.voided && (
                        <button className="small danger" onClick={() => setVoidLine(l)}>
                          Void
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              );
            })}
        </div>

        <dl className="totals">
          <dt>Subtotal</dt>
          <dd>{m(o.subtotal)}</dd>
          {o.discount > 0 && (
            <>
              <dt>Discount</dt>
              <dd>−{m(o.discount)}</dd>
            </>
          )}
          <dt>Tax</dt>
          <dd>{m(o.tax)}</dd>
          {o.paid > 0 && (
            <>
              <dt>Paid</dt>
              <dd>{m(o.paid)}</dd>
            </>
          )}
        </dl>
        <div className="grand-total">
          <span>{o.paid > 0 && o.status === "billed" ? "Balance" : "Total"}</span>
          <strong data-testid="order-total">{m(o.paid > 0 && o.status === "billed" ? o.balance : o.total)}</strong>
        </div>

        {!readOnly && (
          <>
            {editable && (
              <button className="pay-btn" disabled={busy || unsent.length === 0} onClick={sendKOT} data-testid="send-kot">
                Send KOT <kbd>F8</kbd>
              </button>
            )}
            <div className="pad">
              {editable && (
                <button className="pad-btn" onClick={printLast} disabled={!o.kots.length}>
                  Print KOT
                </button>
              )}
              {(o.status === "open" || o.status === "billed") && (
                <button className="pad-btn" onClick={() => setModal("bill")} disabled={busy || unsent.length > 0} title={unsent.length ? "Send or remove the new items first" : ""}>
                  Bill <kbd>F9</kbd>
                </button>
              )}
              {o.status === "billed" && perm.settle && (
                <button className="pad-btn primary" onClick={() => setModal("pay")} data-testid="pay">
                  Pay
                </button>
              )}
              {o.type === "dine_in" && (
                <button className="pad-btn" onClick={() => setModal("move")}>
                  Move table
                </button>
              )}
              {o.status === "billed" && perm.settle && o.payments.length === 0 && (
                <button className="pad-btn" disabled={reopen.isPending} onClick={() => reopen.mutate()}>
                  Reopen
                </button>
              )}
              {perm.void && o.payments.length === 0 && (
                <button className="pad-btn danger" onClick={() => setModal("cancel")}>
                  Cancel order
                </button>
              )}
            </div>
            {editable && (
              <label className="check small">
                <input
                  type="checkbox"
                  checked={autoPrint}
                  onChange={(e) => {
                    setAutoPrint(e.target.checked);
                    writeJSON(PRINT_KOT_KEY, e.target.checked);
                  }}
                />
                Print KOT when sending
              </label>
            )}
            {!editable && o.status === "billed" && (
              <p className="muted small">Billed. {perm.settle ? "Reopen to add dishes." : "The billing counter takes payment."}</p>
            )}
          </>
        )}
        {o.status === "paid" && (
          <button className="pad-btn" onClick={doneAndBack}>
            Back to {o.type === "dine_in" ? "floor" : "orders"}
          </button>
        )}
      </aside>

      {modal === "bill" && <BillModal order={o} onClose={() => setModal(null)} onUpdated={setOrder} onPay={() => setModal("pay")} />}
      {modal === "pay" && (
        <PayModal
          order={o}
          onClose={() => setModal(null)}
          onUpdated={setOrder}
          onDone={() => {
            setModal(null);
            doneAndBack();
          }}
        />
      )}
      {modal === "move" && <MoveTableModal order={o} onClose={() => setModal(null)} onUpdated={setOrder} />}
      {modal === "cancel" && (
        <ReasonModal
          title={`Cancel order #${o.number}`}
          help="Tickets the kitchen hasn't started give their ingredients back."
          presets={["Customer left", "Wrong order", "Duplicate order", "Kitchen can't make it"]}
          confirmLabel="Cancel order"
          busy={cancel.isPending}
          error={cancel.error}
          onClose={() => setModal(null)}
          onConfirm={(r) => cancel.mutate(r)}
        />
      )}
      {voidLine && (
        <ReasonModal
          title={`Void ${qty(voidLine.quantity)} × ${voidLine.name}`}
          help="The kitchen already has this item; its ingredients stay used."
          presets={["Customer changed mind", "Wrong item", "Quality complaint", "Took too long"]}
          confirmLabel="Void item"
          busy={voidSent.isPending}
          error={voidSent.error}
          onClose={() => setVoidLine(null)}
          onConfirm={(reason) => voidSent.mutate({ line: voidLine, reason })}
        />
      )}
      {noteLine && (
        <NoteModal
          line={noteLine}
          onClose={() => setNoteLine(null)}
          onSave={(note) => {
            void replaceLine(noteLine, noteLine.quantity, note);
            setNoteLine(null);
          }}
        />
      )}
    </div>
  );
}

function NoteModal({ line, onClose, onSave }: { line: OrderLine; onClose: () => void; onSave: (note: string) => void }) {
  const [note, setNote] = useState(line.note);
  return (
    <Modal
      title={`Note — ${line.name}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={() => onSave(note.trim())}>
            Save
          </button>
        </>
      }
    >
      <div className="seg">
        {NOTES.map((n) => (
          <button key={n} onClick={() => setNote((cur) => (cur ? `${cur}, ${n}` : n))}>
            {n}
          </button>
        ))}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSave(note.trim());
        }}
      >
        <label className="field">
          <span>Printed on the KOT</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} autoFocus />
        </label>
      </form>
    </Modal>
  );
}
