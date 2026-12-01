import type { OnlineStatus, RestaurantOrder } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime, minutesSince, qty } from "../../lib/format";
import { kotLabel, NoOutlet, platformName, PlatformBadge, useBeepOnNew, useNow, useOnlineConnections, useOutlet } from "./common";
import { ReasonModal } from "./dialogs";

const COLUMNS: { status: OnlineStatus; label: string }[] = [
  { status: "placed", label: "New" },
  { status: "accepted", label: "Accepted · cooking" },
  { status: "ready", label: "Ready for pickup" },
  { status: "dispatched", label: "Dispatched" },
];

type Next = Exclude<OnlineStatus, "placed">;

/**
 * Swiggy / Zomato orders (restaurant orders of type "online"): a board by platform status, polled every 5 s with a
 * beep for new ones. Accepting sends the KOT to the kitchen.
 */
export function OnlineOrdersPage() {
  const { sid, store, perm } = useOutlet();
  const qc = useQueryClient();
  const nav = useNavigate();
  const conns = useOnlineConnections(sid);
  const on = conns.data !== null && conns.data !== undefined;
  const orders = useQuery({
    queryKey: ["restaurant", "online", "orders", sid],
    queryFn: () => api.restaurant.orders(sid, { type: "online", status: "running", limit: 100 }),
    enabled: !!sid && on,
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  });
  const simulate = useMutation({
    mutationFn: () => api.restaurant.simulateOnlineOrder(sid),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["restaurant", "online", "orders", sid] }),
  });
  const list = useMemo(() => (orders.data?.items ?? []).filter((o) => o.online), [orders.data]);
  useBeepOnNew(useMemo(() => (orders.data ? list.filter((o) => o.online!.status === "placed").map((o) => o.id) : undefined), [orders.data, list]), 1046);

  if (!store) return <NoOutlet />;
  if (conns.data === null)
    return (
      <div className="page">
        <div className="page-head">
          <h1>Online orders</h1>
        </div>
        <div className="empty">Online ordering (Swiggy, Zomato) is not turned on for this server.</div>
      </div>
    );
  const connected = (conns.data ?? []).filter((c) => c.enabled);
  const sandbox = connected.some((c) => c.provider === "sandbox");

  return (
    <div className="page wide">
      <div className="page-head">
        <h1>Online orders</h1>
        <span className="muted">
          {connected.length
            ? [...new Set(connected.flatMap((c) => c.platforms))].map(platformName).join(" · ")
            : "Not connected — a manager can set it up under Online settings"}
        </span>
        <div className="spacer" />
        {sandbox && perm.runOutlet && (
          <button onClick={() => simulate.mutate()} disabled={simulate.isPending} title="Sandbox: a test order from the online menu">
            Simulate order
          </button>
        )}
        <button onClick={() => nav("/restaurant/orders")}>Past orders</button>
      </div>
      <ErrorBanner error={conns.error ?? orders.error ?? simulate.error} />
      <div className="online-board" data-testid="online-board">
        {COLUMNS.map((c) => {
          const col = list.filter((o) => o.online!.status === c.status);
          return (
            <section key={c.status} className={`online-col ${c.status}`}>
              <h3>
                {c.label} <span className="badge small">{col.length}</span>
              </h3>
              {col.map((o) => (
                <OnlineCard key={o.id} sid={sid} order={o} />
              ))}
              {col.length === 0 && <div className="muted small c">—</div>}
            </section>
          );
        })}
      </div>
    </div>
  );
}

const REJECT = ["Item out of stock", "Kitchen too busy", "Outlet closing", "Customer asked to cancel"];

function OnlineCard({ sid, order: o }: { sid: string; order: RestaurantOrder }) {
  const { m, perm, tz } = useOutlet();
  const qc = useQueryClient();
  const now = useNow(30_000);
  const [cancelling, setCancelling] = useState(false);
  const info = o.online!;
  const act = useMutation({
    mutationFn: (v: { status: Next; reason?: string }) => api.restaurant.setOnlineStatus(sid, o.id, v.status, v.reason),
    onSuccess: () => {
      setCancelling(false);
      void qc.invalidateQueries({ queryKey: ["restaurant", "online", "orders", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "menu", sid] });
    },
  });
  const btn = (status: Next, label: string, cls = "") => (
    <button className={cls} disabled={act.isPending} onClick={() => act.mutate({ status })}>
      {label}
    </button>
  );
  const lines = o.lines.filter((l) => !l.voided);
  const unmatched = lines.filter((l) => !l.itemId).length;
  // After accepting, the kitchen may have started: cancelling is a manager's call.
  const canCancel = info.status === "placed" || perm.void;

  return (
    <article className={`panel online-card ${info.status}`} data-testid="online-card">
      <header className="row between">
        <span>
          <PlatformBadge platform={o.channel || info.platform} /> <span className="strong mono">#{info.platformOrderId || info.externalId}</span>
        </span>
        <span className="muted small" title={dateTime(o.createdAt, tz)}>
          {minutesSince(o.createdAt, now)} min
        </span>
      </header>
      <ul className="order-lines">
        {lines.map((l) => (
          <li key={l.id}>
            <span className="strong">{qty(l.quantity)} ×</span> {l.name}
            {!l.itemId && (
              <span className="badge warn small" title="Not on our menu: no recipe stock is used for it">
                not on menu
              </span>
            )}
            {l.note && <div className="muted small">» {l.note}</div>}
          </li>
        ))}
      </ul>
      {o.note && <div className="banner small">📝 {o.note}</div>}
      <div className="row between">
        <span className="muted small">
          {o.customer.name}
          {o.customer.phone && ` · ${o.customer.phone}`}
        </span>
        <span className="strong">{m(info.platformTotal ?? o.total)}</span>
      </div>
      {info.paymentMethod && <div className="muted small">Payment: {info.paymentMethod}</div>}
      {o.kots.length > 0 && (
        <div className="muted small">Kitchen: {o.kots.map((k) => `#${k.number} ${kotLabel[k.status].toLowerCase()}`).join(", ")}</div>
      )}
      {(info.rider.status || info.rider.name) && (
        <div className="small">
          🛵 {info.rider.name || "Rider"} {info.rider.phone && `(${info.rider.phone})`} {info.rider.status && `· ${info.rider.status.replace(/[_-]/g, " ")}`}
        </div>
      )}
      {unmatched > 0 && info.status === "placed" && <div className="warn-text small">{unmatched} item(s) aren't on the menu; sync the menu again.</div>}
      <ErrorBanner error={act.error} />
      <footer className="row">
        {info.status === "placed" && btn("accepted", "Accept", "primary")}
        {info.status === "accepted" && btn("ready", "Mark ready", "primary")}
        {info.status === "ready" && btn("dispatched", "Dispatched", "primary")}
        {(info.status === "ready" || info.status === "dispatched") && btn("completed", "Completed", info.status === "dispatched" ? "primary" : "")}
        {canCancel && (
          <button className="danger" onClick={() => setCancelling(true)}>
            {info.status === "placed" ? "Reject" : "Cancel"}
          </button>
        )}
      </footer>
      {cancelling && (
        <ReasonModal
          title={`${info.status === "placed" ? "Reject" : "Cancel"} ${platformName(info.platform)} #${info.platformOrderId}`}
          help={`The customer sees the reason.${info.status === "placed" ? "" : " Tickets the kitchen hasn't started give their ingredients back."}`}
          presets={REJECT}
          confirmLabel={info.status === "placed" ? "Reject order" : "Cancel order"}
          busy={act.isPending}
          error={act.error}
          onClose={() => setCancelling(false)}
          onConfirm={(reason) => act.mutate({ status: "cancelled", reason })}
        />
      )}
    </article>
  );
}
