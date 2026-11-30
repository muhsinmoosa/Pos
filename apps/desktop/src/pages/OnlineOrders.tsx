import type { ChannelItem, OnlineOrder, OnlineOrderStatus } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { Modal } from "../components/Modal";
import { ErrorBanner } from "../components/Notices";
import { Pager } from "../components/Pager";
import { api } from "../lib/api";
import { useChannels } from "../lib/channels";
import { dateTime, money, qty } from "../lib/format";
import { useSession } from "../lib/session";

export function OnlineOrdersPage() {
  const { store, can } = useSession();
  const channels = useChannels(store?.id);
  if (!store) return <div className="empty">No store.</div>;
  if (channels.data === null) return <div className="empty">Online orders are not enabled on this server.</div>;
  const connected = channels.data?.filter((c) => c.enabled) ?? [];
  return (
    <div className="page">
      <div className="page-head">
        <h1>Online orders</h1>
        <span className="muted">
          {connected.length
            ? connected.map((c) => c.platforms.map(platformName).join(", ")).join(" · ")
            : "Not connected — an admin can connect this store in Settings → Online orders"}
        </span>
      </div>
      <nav className="tabs">
        <NavLink to="orders">Orders</NavLink>
        {can.manager && <NavLink to="menu">Online menu</NavLink>}
      </nav>
      <Routes>
        <Route index element={<Navigate to="orders" replace />} />
        <Route path="orders" element={<OrdersTab storeId={store.id} />} />
        {can.manager && <Route path="menu" element={<MenuTab storeId={store.id} />} />}
        <Route path="*" element={<Navigate to="orders" replace />} />
      </Routes>
    </div>
  );
}

export const platformName = (p: string) => (p ? p.charAt(0).toUpperCase() + p.slice(1) : "Online");

const STATUS_LABEL: Record<OnlineOrderStatus, string> = {
  placed: "New",
  accepted: "Preparing",
  ready: "Ready",
  dispatched: "Picked up",
  completed: "Completed",
  cancelled: "Cancelled",
};

const STATUS_CLASS: Record<OnlineOrderStatus, string> = {
  placed: "warn",
  accepted: "",
  ready: "ok",
  dispatched: "ok",
  completed: "",
  cancelled: "danger",
};

type Filter = "open" | "completed" | "cancelled" | "all";

// ---------- Orders ----------

function OrdersTab({ storeId }: { storeId: string }) {
  const { can } = useSession();
  const qc = useQueryClient();
  const channels = useChannels(storeId);
  const [filter, setFilter] = useState<Filter>("open");
  const [offset, setOffset] = useState(0);
  const limit = 20;
  const orders = useQuery({
    queryKey: ["onlineOrders", storeId, filter, offset],
    queryFn: () => api.onlineOrders(storeId, { status: filter === "all" ? undefined : filter, limit, offset }),
    refetchInterval: 10_000,
  });
  const simulate = useMutation({
    mutationFn: () => api.simulateOnlineOrder(storeId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["onlineOrders", storeId] }),
  });
  const hasSandbox = channels.data?.some((c) => c.provider === "sandbox" && c.enabled);

  return (
    <section>
      <div className="filters">
        <div className="seg">
          {(["open", "completed", "cancelled", "all"] as Filter[]).map((f) => (
            <button
              key={f}
              className={filter === f ? "active" : ""}
              onClick={() => {
                setFilter(f);
                setOffset(0);
              }}
            >
              {f === "open" ? "Open" : f === "all" ? "All" : STATUS_LABEL[f]}
            </button>
          ))}
        </div>
        <div className="spacer" />
        {hasSandbox && can.manager && (
          <button onClick={() => simulate.mutate()} disabled={simulate.isPending} title="Sandbox: a test order from the online menu">
            Simulate order
          </button>
        )}
      </div>
      <ErrorBanner error={orders.error ?? simulate.error} />
      {orders.data?.items.length === 0 && (
        <div className="empty">{filter === "open" ? "No open online orders. New orders appear here with a beep." : "No orders."}</div>
      )}
      <div className="order-board">
        {orders.data?.items.map((o) => <OrderCard key={o.id} storeId={storeId} order={o} />)}
      </div>
      {orders.data && <Pager offset={offset} limit={limit} total={orders.data.total} onChange={setOffset} />}
    </section>
  );
}

function OrderCard({ storeId, order: o }: { storeId: string; order: OnlineOrder }) {
  const { currency, store } = useSession();
  const qc = useQueryClient();
  const [cancelling, setCancelling] = useState(false);
  const m = useMutation({
    mutationFn: (v: { status: Exclude<OnlineOrderStatus, "placed">; reason?: string }) =>
      api.setOnlineOrderStatus(storeId, o.id, v.status, v.reason),
    onSuccess: () => {
      setCancelling(false);
      void qc.invalidateQueries({ queryKey: ["onlineOrders", storeId] });
      void qc.invalidateQueries({ queryKey: ["inventory"] });
    },
  });
  const unmatched = o.lines.filter((l) => !l.productId).length;
  const act = (status: Exclude<OnlineOrderStatus, "placed">, label: string, cls = "") => (
    <button className={cls} disabled={m.isPending} onClick={() => m.mutate({ status })}>
      {label}
    </button>
  );

  return (
    <article className={`panel order-card ${o.status}`}>
      <header className="row between">
        <div>
          <span className="badge">{platformName(o.platform)}</span>{" "}
          <span className="strong mono">#{o.platformOrderId || o.externalId}</span>
        </div>
        <span className={`badge ${STATUS_CLASS[o.status]}`}>{STATUS_LABEL[o.status]}</span>
      </header>
      <div className="muted small">
        {dateTime(o.placedAt, store?.timezone)}
        {o.paymentMethod && ` · ${o.paymentMethod}`}
      </div>
      <ul className="order-lines">
        {o.lines.map((l, i) => (
          <li key={i}>
            <span className="strong">{qty(l.quantity)} ×</span> {l.name}
            {!l.productId && (
              <span className="badge warn small" title="Not one of this store's products: stock isn't deducted for it">
                not matched
              </span>
            )}
            {l.note && <div className="muted small">{l.note}</div>}
          </li>
        ))}
      </ul>
      {o.instructions && <div className="banner">📝 {o.instructions}</div>}
      <div className="row between">
        <span className="muted small">
          {o.customerName}
          {o.customerPhone && ` · ${o.customerPhone}`}
        </span>
        <span className="strong">{money(o.total, currency)}</span>
      </div>
      {o.rider.status && (
        <div className="muted small">
          🛵 Rider: {o.rider.name || "—"} {o.rider.phone && `(${o.rider.phone})`} · {o.rider.status.replace(/[_-]/g, " ")}
        </div>
      )}
      {o.status === "cancelled" && o.cancelReason && <div className="error-text small">Cancelled: {o.cancelReason}</div>}
      {unmatched > 0 && o.status === "placed" && (
        <div className="warn-text small">{unmatched} item(s) aren't linked to a product; push the online menu again.</div>
      )}
      <ErrorBanner error={m.error} />
      <footer className="row">
        {o.status === "placed" && (
          <>
            {act("accepted", "Accept", "primary")}
            <button className="danger" onClick={() => setCancelling(true)}>
              Reject
            </button>
          </>
        )}
        {o.status === "accepted" && (
          <>
            {act("ready", "Food ready", "primary")}
            <button onClick={() => setCancelling(true)}>Cancel</button>
          </>
        )}
        {o.status === "ready" && (
          <>
            {act("dispatched", "Picked up", "primary")}
            {act("completed", "Completed")}
            <button onClick={() => setCancelling(true)}>Cancel</button>
          </>
        )}
        {o.status === "dispatched" && act("completed", "Completed", "primary")}
      </footer>
      {cancelling && (
        <CancelModal
          title={o.status === "placed" ? "Reject order" : "Cancel order"}
          busy={m.isPending}
          error={m.error}
          onClose={() => setCancelling(false)}
          onConfirm={(reason) => m.mutate({ status: "cancelled", reason })}
          restock={o.stockDeducted}
        />
      )}
    </article>
  );
}

const REASONS = ["Item out of stock", "Kitchen too busy", "Store closing", "Customer asked to cancel"];

function CancelModal({
  title,
  busy,
  error,
  restock,
  onClose,
  onConfirm,
}: {
  title: string;
  busy: boolean;
  error: unknown;
  restock: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Back</button>
          <button className="danger" disabled={!reason.trim() || busy} onClick={() => onConfirm(reason.trim())}>
            {title}
          </button>
        </>
      }
    >
      <p className="muted">The customer sees the reason. {restock && "The items go back into stock."}</p>
      <div className="seg">
        {REASONS.map((r) => (
          <button key={r} className={reason === r ? "active" : ""} onClick={() => setReason(r)}>
            {r}
          </button>
        ))}
      </div>
      <label className="field">
        <span>Reason</span>
        <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} autoFocus />
      </label>
      <ErrorBanner error={error} />
    </Modal>
  );
}

// ---------- Online menu ----------

function MenuTab({ storeId }: { storeId: string }) {
  const { currency } = useSession();
  const qc = useQueryClient();
  const channels = useChannels(storeId);
  const [q, setQ] = useState("");
  const [listedOnly, setListedOnly] = useState(false);
  const [offset, setOffset] = useState(0);
  const limit = 50;
  const key = ["channelItems", storeId, q, listedOnly, offset];
  const items = useQuery({
    queryKey: key,
    queryFn: () => api.channelItems(storeId, { q, listed: listedOnly || undefined, limit, offset }),
  });
  const update = useMutation({
    mutationFn: (v: { pid: string; c: { listed?: boolean; available?: boolean; syncStock?: boolean } }) =>
      api.updateChannelItem(storeId, v.pid, v.c),
    onSuccess: (it) => {
      qc.setQueryData(key, (old: typeof items.data) =>
        old ? { ...old, items: old.items.map((x) => (x.productId === it.productId ? it : x)) } : old,
      );
      void qc.invalidateQueries({ queryKey: ["channels", storeId] });
    },
  });
  const connected = channels.data?.filter((c) => c.enabled) ?? [];
  const push = useMutation({
    mutationFn: () => Promise.all(connected.map((c) => api.pushChannelMenu(storeId, c.provider))),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["channels", storeId] }),
  });
  const storeOpen = useMutation({
    mutationFn: (open: boolean) => Promise.all(connected.map((c) => api.setChannelStoreOpen(storeId, c.provider, open))),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["channels", storeId] }),
  });

  const toggle = (it: ChannelItem, c: { listed?: boolean; available?: boolean; syncStock?: boolean }) =>
    update.mutate({ pid: it.productId, c });

  return (
    <section>
      <p className="muted">
        Listed products are sent to {connected.flatMap((c) => c.platforms).map(platformName).join(" and ") || "the platforms"} about a
        minute after a change (all changes together). A product shows as sold out online when you switch it off, or — with
        “Follow stock” — when this store's stock reaches 0. Accepting an order deducts stock.
      </p>
      <div className="filters">
        <input className="search" placeholder="Search products" value={q} onChange={(e) => (setQ(e.target.value), setOffset(0))} />
        <label className="check">
          <input type="checkbox" checked={listedOnly} onChange={(e) => (setListedOnly(e.target.checked), setOffset(0))} />
          Listed only
        </label>
        <div className="spacer" />
        <button disabled={!connected.length || push.isPending} onClick={() => push.mutate()}>
          Push menu now
        </button>
        <button disabled={!connected.length || storeOpen.isPending} onClick={() => storeOpen.mutate(true)}>
          Open store online
        </button>
        <button
          className="danger"
          disabled={!connected.length || storeOpen.isPending}
          onClick={() => confirm("Stop taking online orders until you open the store again?") && storeOpen.mutate(false)}
        >
          Close store online
        </button>
      </div>
      {(push.isSuccess || storeOpen.isSuccess) && <div className="banner">Sent. Check Settings → Online orders if it doesn't show up.</div>}
      <ErrorBanner error={items.error ?? update.error ?? push.error ?? storeOpen.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Product</th>
            <th>Category</th>
            <th className="num">Price</th>
            <th className="num">Stock</th>
            <th>Listed online</th>
            <th>Available</th>
            <th>Follow stock</th>
            <th>Online now</th>
          </tr>
        </thead>
        <tbody>
          {items.data?.items.map((it) => (
            <tr key={it.productId} className={it.active ? "" : "muted"}>
              <td className="strong">
                {it.name}
                {!it.active && <span className="badge small">inactive</span>}
              </td>
              <td>{it.category}</td>
              <td className="num">{money(it.price, currency)}</td>
              <td className={`num ${it.quantity <= 0 ? "error-text" : ""}`}>{qty(it.quantity)}</td>
              <td>
                <input type="checkbox" checked={it.listed} disabled={update.isPending} onChange={(e) => toggle(it, { listed: e.target.checked })} />
              </td>
              <td>
                <input
                  type="checkbox"
                  checked={it.available}
                  disabled={update.isPending || !it.listed}
                  onChange={(e) => toggle(it, { available: e.target.checked })}
                />
              </td>
              <td>
                <input
                  type="checkbox"
                  checked={it.syncStock}
                  disabled={update.isPending || !it.listed}
                  onChange={(e) => toggle(it, { syncStock: e.target.checked })}
                />
              </td>
              <td>{it.listed ? <span className={`badge ${it.inStock ? "ok" : "danger"}`}>{it.inStock ? "In stock" : "Sold out"}</span> : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {items.data && <Pager offset={offset} limit={limit} total={items.data.total} onChange={setOffset} />}
    </section>
  );
}
