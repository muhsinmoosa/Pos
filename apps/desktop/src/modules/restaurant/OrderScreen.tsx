import type { MenuItem, OrderLine, OrderLineInput, RestaurantOrder } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { CustomerPicker } from "../../components/CustomerPicker";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api, errorMessage, uuid } from "../../lib/api";
import { ApprovalCancelled, useApproval } from "../../lib/approval";
import { dateTime, pct, qty, roundQty } from "../../lib/format";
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
import { BillModal, BillView, MergeModal, MoveTableModal, PayModal, PrintBillButton, ReasonModal, SplitModal } from "./dialogs";
import { CreditNotes, RefundModal } from "./refunds";
import { isOffline, orderOf, restaurantOutbox, useRestaurantOutbox, type ActionEntry } from "./outbox";
import { lineDetail, printKOTs } from "./print";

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
  if (!o.inWindow) return <span className="badge small">{item.availableFrom ? `From ${item.availableFrom}` : "Not now"}</span>;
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
  const [modal, setModal] = useState<null | "bill" | "pay" | "move" | "cancel" | "split" | "merge" | "customer" | "reopen" | "refund">(null);
  const [course, setCourse] = useState(0);
  const [seat, setSeat] = useState(0);
  const [pick, setPick] = useState<{ item: MenuItem; quantity: number } | null>(null);
  const [checks, setChecks] = useState<RestaurantOrder[] | null>(null);
  const approve = useApproval();
  const queuedAll = useRestaurantOutbox();
  const queued = useMemo(() => queuedAll.filter((e) => orderOf(e.action) === oid), [queuedAll, oid]);
  const [noteLine, setNoteLine] = useState<OrderLine | null>(null);
  const [voidLine, setVoidLine] = useState<OrderLine | null>(null);
  const [lastKots, setLastKots] = useState<RestaurantOrder["kots"]>([]);
  const [autoPrint, setAutoPrint] = useState(() => readJSON<boolean>(PRINT_KOT_KEY, false));
  const searchRef = useRef<HTMLInputElement>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const o = useMemo(() => withQueued(order.data, queued, menu.data ?? []), [order.data, queued, menu.data]);
  const readOnly = !o || o.status === "paid" || o.status === "cancelled" || o.type === "online" || !perm.take;
  const editable = !!o && o.status === "open" && !readOnly;

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 2500);
    return () => clearTimeout(t);
  }, [flash]);

  const focusSearch = useCallback(() => requestAnimationFrame(() => searchRef.current?.focus()), []);

  // Only dishes sold on this order's channel (menus by channel); dishes outside their hours show as "not now".
  const items = useMemo(
    () => (menu.data ?? []).filter((i) => !o || !i.outlet || i.outlet.channels.length === 0 || i.outlet.channels.includes(o.type)),
    [menu.data, o],
  );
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

  /**
   * Adds lines with client IDs. While the order has actions waiting (offline), or when the server can't be reached,
   * they join the outbox and replay later (the IDs make that safe).
   */
  const addLines = async (lines: OrderLineInput[]): Promise<RestaurantOrder | void> => {
    const withIds = lines.map((l) => ({ ...l, id: uuid() }));
    if (restaurantOutbox.pending(oid)) return restaurantOutbox.enqueue(sid, { kind: "lines", orderId: oid, lines: withIds });
    try {
      return await api.restaurant.addLines(sid, oid, withIds);
    } catch (e) {
      if (!isOffline(e)) throw e;
      restaurantOutbox.enqueue(sid, { kind: "lines", orderId: oid, lines: withIds }, errorMessage(e));
    }
  };

  /** What a line was ordered with, to add it again (new quantity or note). */
  const inputOf = (l: OrderLine, quantity: number, note: string): OrderLineInput => ({
    itemId: l.itemId!,
    variantId: l.variantId ?? undefined,
    addons: l.modifiers.map((x) => x.id),
    quantity,
    note,
    course: l.course,
    seat: l.seat,
  });

  /** Sets an unsent line to a new quantity/note: the new line is added first, then the old one voided. */
  const replaceLine = (line: OrderLine, quantity: number, note: string) =>
    run(async () => {
      if (queued.length) return setFlash({ kind: "error", text: "Wait until the order is synced to change items" });
      if (quantity <= 0) return api.restaurant.voidLine(sid, oid, line.id);
      if (!line.itemId) return;
      await addLines([inputOf(line, quantity, note)]);
      return api.restaurant.voidLine(sid, oid, line.id);
    });

  const add = (item: MenuItem, quantity = 1, choice?: { variantId?: string; addons?: string[] }) => {
    if (!editable) return;
    if (item.outlet && !item.outlet.available) {
      const why = !item.outlet.enabled ? "switched off today" : !item.outlet.inWindow ? "not served at this time" : "sold out";
      setFlash({ kind: "error", text: `${item.name} is ${why}` });
      return;
    }
    if (!choice && (item.variants.length > 0 || item.addonGroups.length > 0)) {
      setPick({ item, quantity });
      return;
    }
    setQuery("");
    focusSearch();
    void run(async () => {
      const cur = current();
      const plain = !choice?.variantId && !choice?.addons?.length;
      const same =
        plain && !queued.length
          ? cur?.lines.find((l) => !l.kotId && !l.voided && l.itemId === item.id && !l.note && !l.variantId && !l.modifiers.length && l.course === course && l.seat === seat)
          : undefined;
      if (same) {
        await addLines([{ itemId: item.id, quantity: roundQty(same.quantity + quantity), course, seat }]);
        return api.restaurant.voidLine(sid, oid, same.id);
      }
      return addLines([{ itemId: item.id, quantity, course, seat, ...choice }]);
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

  /** Sends the new items (or one course) to the kitchen; queued like the items when offline. */
  const sendKOT = (fire = 0) => {
    const cur = o;
    if (!cur || !editable || busy) return;
    if (!cur.lines.some((l) => !l.kotId && !l.voided && l.accepted && (!fire || l.course === fire))) {
      setFlash({ kind: "error", text: "Nothing new to send" });
      return;
    }
    const before = new Set(cur.kots.map((k) => k.id));
    const requestId = uuid();
    const queueIt = (err?: unknown) => {
      restaurantOutbox.enqueue(sid, { kind: "kot", orderId: oid, course: fire || undefined, requestId }, err ? errorMessage(err) : undefined);
      setFlash({ kind: "ok", text: "Offline: the KOT goes to the kitchen when the connection is back" });
    };
    if (restaurantOutbox.pending(oid)) return queueIt();
    void run(async () => {
      let next: RestaurantOrder;
      try {
        next = await api.restaurant.sendKOT(sid, oid, { course: fire || undefined, requestId });
      } catch (e) {
        if (!isOffline(e)) throw e;
        return queueIt(e);
      }
      const fresh = next.kots.filter((k) => !before.has(k.id));
      setLastKots(fresh);
      void qc.invalidateQueries({ queryKey: ["restaurant", "menu", sid] }); // portions left changed
      if (autoPrint && fresh.length) printKOTs(next, fresh, store?.timezone).catch((e) => setFlash({ kind: "error", text: errorMessage(e) }));
      return next;
    }, fire ? `Course ${fire} fired` : "Sent to the kitchen");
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
  // Reopen, cancel and voids of sent items need a manager: their PIN is asked for when the user isn't one.
  const reopen = useMutation({
    mutationFn: (reason: string) => approve((pin) => api.restaurant.reopen(sid, oid, reason, pin), `Reopen ${o?.orderNo ?? "the bill"}`),
    onSuccess: (next) => {
      setOrder(next);
      setModal(null);
    },
  });
  const cancel = useMutation({
    mutationFn: (reason: string) => approve((pin) => api.restaurant.cancel(sid, oid, reason, pin), `Cancel ${o?.orderNo ?? "the order"}`),
    onSuccess: (next) => {
      setOrder(next);
      setModal(null);
    },
  });
  const voidSent = useMutation({
    mutationFn: (v: { line: OrderLine; reason: string }) =>
      approve((pin) => api.restaurant.voidLine(sid, oid, v.line.id, v.reason, pin), `Void ${v.line.name}`),
    onSuccess: (next) => {
      setOrder(next);
      setVoidLine(null);
    },
  });
  const guest = useMutation({
    mutationFn: (r: { accept?: string[]; reject?: string[] }) => api.restaurant.reviewGuestLines(sid, oid, r),
    onSuccess: setOrder,
    onError: (e) => setFlash({ kind: "error", text: errorMessage(e) }),
  });
  const setCustomer = useMutation({
    mutationFn: (customerId: string) => api.restaurant.setOrderCustomer(sid, oid, customerId),
    onSuccess: (next) => {
      setOrder(next);
      setModal(null);
    },
    onError: (e) => setFlash({ kind: "error", text: errorMessage(e) }),
  });
  const shownError = (e: unknown) => (e instanceof ApprovalCancelled ? null : e);

  if (!store) return <NoOutlet />;
  if (order.error && !o) return <div className="page"><ErrorBanner error={order.error} /></div>;

  if (!o) return <div className="empty">Loading order…</div>;

  const unsent = o.lines.filter((l) => !l.kotId && !l.voided && l.accepted);
  const guestWaiting = o.lines.filter((l) => l.guest && !l.accepted && !l.voided);
  const courses = [...new Set(unsent.map((l) => l.course).filter((c) => c > 0))].sort();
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
              {o.status === "paid" && o.type !== "online" && perm.settle && o.refunded < o.total && (
                <button className="danger" onClick={() => setModal("refund")} data-testid="refund">
                  Refund…
                </button>
              )}
            </div>
            <CreditNotes order={o} />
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
        {queued.length > 0 && (
          <div className="banner warn small">
            {queued.length} change{queued.length === 1 ? "" : "s"} waiting to reach the server{queued.some((e) => e.failed) ? " (some failed: see the top bar)" : ""}.
          </div>
        )}
        <div className="row small">
          <div className="grow">
            {o.customer.name || o.customer.phone ? (
              <>
                {o.customer.name} {o.customer.phone && `· ${o.customer.phone}`}
                {o.customer.taxId && <span className="badge small">B2B {o.customer.taxId}</span>}
                {o.customer.address && <div className="muted">{o.customer.address}</div>}
              </>
            ) : (
              <span className="muted">No customer</span>
            )}
          </div>
          {perm.take && (o.status === "open" || o.status === "billed") && o.paid === 0 && o.type !== "online" && !queued.length && (
            <>
              <button className="small" onClick={() => setModal("customer")}>
                {o.customerId ? "Change" : "Customer"}
              </button>
              {o.customerId && (
                <button className="small" onClick={() => setCustomer.mutate("")}>
                  Unlink
                </button>
              )}
            </>
          )}
        </div>
        {(o.checks.length > 0 || o.parentId) && (
          <div className="small">
            {o.parentId && (
              <button className="link small" onClick={() => nav(`/restaurant/order/${o.parentId}`)}>
                ‹ Split from another check
              </button>
            )}
            {o.checks.map((c) => (
              <button key={c.id} className="link small" onClick={() => nav(`/restaurant/order/${c.id}`)}>
                Check {c.orderNo} · {m(c.total)} · {c.status}
              </button>
            ))}
          </div>
        )}
        {o.note && <div className="banner small">📝 {o.note}</div>}

        <div className="ticket-lines">
          {guestWaiting.length > 0 && (
            <div className="kot-group unsent" data-testid="guest-group">
              <div className="kot-head">
                <strong>Guest order (QR)</strong>
                <div className="spacer" />
                {editable && (
                  <button className="small primary" disabled={guest.isPending} onClick={() => guest.mutate({ accept: guestWaiting.map((l) => l.id) })}>
                    Accept all
                  </button>
                )}
              </div>
              {guestWaiting.map((l) => (
                <div key={l.id} className="tline">
                  <span className="tqty">{qty(l.quantity)}</span>
                  <div className="grow">
                    <div>{l.name}</div>
                    {lineDetail(l) && <div className="muted small">{lineDetail(l)}</div>}
                    {l.note && <div className="muted small">» {l.note}</div>}
                  </div>
                  <span className="num">{m(l.amount)}</span>
                  {editable && (
                    <>
                      <button className="small" onClick={() => guest.mutate({ accept: [l.id] })}>
                        Accept
                      </button>
                      <button className="small danger" onClick={() => guest.mutate({ reject: [l.id] })}>
                        Reject
                      </button>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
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
                    {lineDetail(l) && <div className="muted small">{lineDetail(l)}</div>}
                    {(l.course > 0 || l.seat > 0) && (
                      <div className="muted small">
                        {l.course > 0 && `Course ${l.course}`} {l.seat > 0 && `· Seat ${l.seat}`}
                      </div>
                    )}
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
          {o.lines.some((l) => l.kotId === "queued") && (
            <div className="kot-group">
              <div className="kot-head">
                <strong>To the kitchen when back online</strong>
              </div>
              {o.lines
                .filter((l) => l.kotId === "queued")
                .map((l) => (
                  <div key={l.id} className="tline">
                    <span className="tqty">{qty(l.quantity)}</span>
                    <div className="grow">{l.name}</div>
                    <span className="num">{m(l.amount)}</span>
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
                        {lineDetail(l) && <div className="muted small">{lineDetail(l)}</div>}
                        {l.seat > 0 && <div className="muted small">Seat {l.seat}</div>}
                        {l.note && <div className="muted small">» {l.note}</div>}
                        {l.voided && l.voidReason && <div className="error-text small">Void: {l.voidReason}</div>}
                      </div>
                      <span className="num">{m(l.amount)}</span>
                      {editable && perm.take && !l.voided && !queued.length && (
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
          {o.charges.map((c) => (
            <Fragment key={c.kind}>
              <dt>{c.kind === "service" ? `Service ${pct(c.rateBps)}` : c.name}</dt>
              <dd>{m(c.total)}</dd>
            </Fragment>
          ))}
          <dt>Tax</dt>
          <dd>{m(o.tax)}</dd>
          {o.roundOff !== 0 && (
            <>
              <dt>Round off</dt>
              <dd>{m(o.roundOff)}</dd>
            </>
          )}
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
              <div className="row">
                <label className="field inline small">
                  <span>Course</span>
                  <select value={course} onChange={(e) => setCourse(Number(e.target.value))}>
                    <option value={0}>None</option>
                    {[1, 2, 3, 4].map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field inline small">
                  <span>Seat</span>
                  <input type="number" min={0} max={50} value={seat} onChange={(e) => setSeat(Math.max(0, Math.min(50, Number(e.target.value) || 0)))} style={{ width: "4em" }} />
                </label>
              </div>
            )}
            {editable && (
              <button className="pay-btn" disabled={busy || unsent.length === 0} onClick={() => sendKOT()} data-testid="send-kot">
                Send {courses.length ? "all" : "KOT"} <kbd>F8</kbd>
              </button>
            )}
            {editable && courses.length > 0 && (
              <div className="row">
                {courses.map((c) => (
                  <button key={c} className="pad-btn" disabled={busy} onClick={() => sendKOT(c)}>
                    Fire course {c}
                  </button>
                ))}
              </div>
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
              {(o.status === "open" || o.status === "billed") && o.paid === 0 && o.type !== "online" && !queued.length && (
                <>
                  <button className="pad-btn" onClick={() => setModal("split")}>
                    Split bill
                  </button>
                  {o.status === "open" && (
                    <button className="pad-btn" onClick={() => setModal("merge")}>
                      Merge table
                    </button>
                  )}
                </>
              )}
              {o.status === "billed" && perm.take && o.payments.length === 0 && (
                <button className="pad-btn" disabled={reopen.isPending} onClick={() => setModal("reopen")}>
                  Reopen
                </button>
              )}
              {perm.take && o.payments.length === 0 && !queued.length && (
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

      {modal === "refund" && (
        <RefundModal
          order={o}
          onClose={() => setModal(null)}
          onDone={(r) => {
            setModal(null);
            setFlash({ kind: "ok", text: `${r.creditNoteNo}: ${m(r.amount)} refunded${r.voucherCode ? ` (voucher ${r.voucherCode})` : ""}` });
            api.restaurant.order(o.storeId, o.id).then(setOrder).catch(() => undefined);
          }}
        />
      )}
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
      {modal === "merge" && <MergeModal order={o} onClose={() => setModal(null)} onUpdated={setOrder} />}
      {modal === "split" && (
        <SplitModal
          order={o}
          onClose={() => setModal(null)}
          onSplit={(list) => {
            setOrder(list[0]);
            setChecks(list);
            setModal(null);
          }}
        />
      )}
      {checks && (
        <Modal title="Checks" onClose={() => setChecks(null)}>
          <p className="muted">Each check is billed and paid on its own.</p>
          <div className="table-grid small">
            {checks.map((c) => (
              <button
                key={c.id}
                className="table-tile"
                onClick={() => {
                  setChecks(null);
                  nav(`/restaurant/order/${c.id}`);
                }}
              >
                <span className="table-name">{c.orderNo}</span>
                <span className="muted small">{m(c.total)}</span>
              </button>
            ))}
          </div>
        </Modal>
      )}
      {modal === "customer" && (
        <CustomerPicker
          onPick={(c) => setCustomer.mutate(c.id)}
          onClose={() => setModal(null)}
        />
      )}
      {modal === "reopen" && (
        <ReasonModal
          title={`Reopen ${o.invoiceNo || o.orderNo}`}
          help="A manager approves reopening a printed bill."
          presets={["Add items", "Wrong item billed", "Customer changed order"]}
          confirmLabel="Reopen"
          busy={reopen.isPending}
          error={shownError(reopen.error)}
          onClose={() => setModal(null)}
          onConfirm={(r) => reopen.mutate(r)}
        />
      )}
      {pick && (
        <OptionsModal
          item={pick.item}
          quantity={pick.quantity}
          onClose={() => setPick(null)}
          onAdd={(choice) => {
            add(pick.item, pick.quantity, choice);
            setPick(null);
          }}
        />
      )}
      {modal === "cancel" && (
        <ReasonModal
          title={`Cancel order #${o.number}`}
          help="Tickets the kitchen hasn't started give their ingredients back."
          presets={["Customer left", "Wrong order", "Duplicate order", "Kitchen can't make it"]}
          confirmLabel="Cancel order"
          busy={cancel.isPending}
          error={shownError(cancel.error)}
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
          error={shownError(voidSent.error)}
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

/** Picks a dish's variant and add-ons (within each group's min and max) before it is added. */
function OptionsModal({
  item,
  quantity,
  onClose,
  onAdd,
}: {
  item: MenuItem;
  quantity: number;
  onClose: () => void;
  onAdd: (c: { variantId?: string; addons: string[] }) => void;
}) {
  const { m } = useOutlet();
  const [variant, setVariant] = useState(item.variants[0]?.id ?? "");
  const [addons, setAddons] = useState<Set<string>>(new Set());
  const problems = item.addonGroups
    .map((g) => {
      const n = g.addons.filter((a) => addons.has(a.id)).length;
      return n < g.minSelect || n > g.maxSelect ? `${g.name}: choose ${g.minSelect === g.maxSelect ? g.minSelect : `${g.minSelect}–${g.maxSelect}`}` : "";
    })
    .filter(Boolean);
  const base = item.variants.find((v) => v.id === variant)?.price ?? item.outlet?.price ?? item.price;
  const price = base + item.addonGroups.flatMap((g) => g.addons).filter((a) => addons.has(a.id)).reduce((s, a) => s + a.price, 0);
  return (
    <Modal
      title={`${quantity > 1 ? `${quantity} × ` : ""}${item.name}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={problems.length > 0} onClick={() => onAdd({ variantId: variant || undefined, addons: [...addons] })}>
            Add · {m(price)}
          </button>
        </>
      }
    >
      {item.variants.length > 0 && (
        <div className="seg">
          {item.variants.map((v) => (
            <button key={v.id} className={variant === v.id ? "active" : ""} onClick={() => setVariant(v.id)}>
              {v.name} · {m(v.price)}
            </button>
          ))}
        </div>
      )}
      {item.addonGroups.map((g) => (
        <fieldset key={g.id} className="field">
          <legend>
            {g.name} <span className="muted small">{g.minSelect ? `choose ${g.minSelect}${g.maxSelect > g.minSelect ? `–${g.maxSelect}` : ""}` : `up to ${g.maxSelect}`}</span>
          </legend>
          {g.addons.map((a) => (
            <label key={a.id} className="check">
              <input
                type={g.maxSelect === 1 ? "radio" : "checkbox"}
                name={g.id}
                checked={addons.has(a.id)}
                onChange={(e) => {
                  const next = new Set(addons);
                  if (g.maxSelect === 1) for (const x of g.addons) next.delete(x.id);
                  if (e.target.checked) next.add(a.id);
                  else next.delete(a.id);
                  setAddons(next);
                }}
              />
              {a.name} {a.price > 0 && <span className="muted">+{m(a.price)}</span>}
            </label>
          ))}
        </fieldset>
      ))}
      {problems.length > 0 && <p className="warn-text small">{problems.join(" · ")}</p>}
    </Modal>
  );
}

/**
 * The order as the server has it plus actions still in the outbox (offline): queued lines show as unsent at the
 * menu price, a queued KOT marks them as on their way. For an order opened offline, a local stand-in.
 */
function withQueued(o: RestaurantOrder | undefined, queued: ActionEntry[], menu: MenuItem[]): RestaurantOrder | undefined {
  if (!queued.length) return o;
  const create = queued.find((e) => e.action.kind === "create");
  let base = o;
  if (!base) {
    if (!create || create.action.kind !== "create") return undefined;
    const c = create.action.order;
    base = {
      id: c.id, storeId: create.storeId, number: 0, orderNo: "Not synced", type: c.type, channel: "pos", table: null, covers: c.covers ?? 0,
      status: "open", customerId: null, customer: { name: c.customer?.name ?? "", phone: c.customer?.phone ?? "", address: c.customer?.address ?? "", taxId: "", region: "" },
      note: c.note ?? "", discountBps: 0, subtotal: 0, discount: 0, tax: 0, chargesTotal: 0, charges: [], serviceChargeBps: 0, roundOff: 0, total: 0,
      paid: 0, change: 0, tips: 0, pointsEarned: 0, refunded: 0, refunds: [], balance: 0, invoiceNo: "", sellerRegion: "", placeOfSupply: "", interRegion: false,
      taxSummary: [], parentId: null, mergedInto: null, checks: [], pendingGuestLines: 0, cancelReason: "", waiterName: "", lines: [], kots: [],
      payments: [], online: null, createdAt: create.queuedAt, billedAt: null, closedAt: null,
    };
  }
  const known = new Set(base.lines.map((l) => l.id));
  const byId = new Map(menu.map((i) => [i.id, i]));
  const lines = [...base.lines];
  for (const e of queued) {
    const a = e.action;
    const add = a.kind === "lines" ? a.lines : a.kind === "create" ? (a.order.lines ?? []).map((l, i) => ({ ...l, id: `${a.order.id}-${i}` })) : [];
    for (const l of add) {
      if (known.has(l.id)) continue;
      const it = byId.get(l.itemId);
      const variant = it?.variants.find((v) => v.id === l.variantId);
      const mods = it?.addonGroups.flatMap((g) => g.addons.map((x) => ({ ...x, group: g.name }))).filter((x) => l.addons?.includes(x.id)) ?? [];
      const unitPrice = (variant?.price ?? it?.outlet?.price ?? 0) + mods.reduce((s, x) => s + x.price, 0);
      const amount = Math.round(unitPrice * l.quantity);
      lines.push({
        id: l.id, itemId: l.itemId, variantId: l.variantId ?? null, name: (it?.name ?? "Item") + (variant ? ` (${variant.name})` : ""),
        station: it?.station ?? "kitchen", quantity: l.quantity, unitPrice, taxRateBps: 0, taxCode: "", note: l.note ?? "", modifiers: mods,
        parts: [], course: l.course ?? 0, seat: l.seat ?? 0, guest: false, accepted: true, amount, discount: 0, taxable: amount, tax: 0, total: amount,
        taxComponents: [], kotId: null, kotNumber: null, voided: false, voidReason: "", refundedQuantity: 0,
      });
    }
    if (a.kind === "kot") for (const l of lines) if (!l.kotId && !l.voided && (!a.course || l.course === a.course)) l.kotId = "queued";
  }
  const total = lines.filter((l) => !l.voided).reduce((s, l) => s + l.total, 0);
  return { ...base, lines, total: Math.max(base.total, total), subtotal: Math.max(base.subtotal, total) };
}
