import type { RestaurantOrderStatus, RestaurantOrderType } from "@pos/api-client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ErrorBanner } from "../../components/Notices";
import { Pager } from "../../components/Pager";
import { api } from "../../lib/api";
import { dateTime } from "../../lib/format";
import { NoOutlet, orderPlace, OrderStatusBadge, PlatformBadge, typeLabel, useOutlet } from "./common";
import { PrintBillButton } from "./dialogs";

const LIMIT = 30;
type Tab = "running" | "paid" | "cancelled" | "all";
const TABS: { id: Tab; label: string }[] = [
  { id: "running", label: "Running" },
  { id: "paid", label: "Paid" },
  { id: "cancelled", label: "Cancelled" },
  { id: "all", label: "All" },
];

/** Every order of the outlet: running, paid, cancelled; click one to open it (closed ones read-only). */
export function OrdersPage() {
  const { sid, store, m, today } = useOutlet();
  const nav = useNavigate();
  const [tab, setTab] = useState<Tab>("running");
  const [type, setType] = useState<RestaurantOrderType | "">("");
  const [date, setDate] = useState(today);
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    const t = setTimeout(() => (setSearch(q.trim()), setOffset(0)), 250);
    return () => clearTimeout(t);
  }, [q]);

  const status: RestaurantOrderStatus | "running" | undefined = tab === "all" ? undefined : tab;
  const orders = useQuery({
    queryKey: ["restaurant", "orders", sid, tab, type, date, search, offset],
    queryFn: () =>
      api.restaurant.orders(sid, {
        status,
        type: type || undefined,
        // Running orders are whatever is open now; closed ones are looked up by day.
        date: tab === "running" ? undefined : date || undefined,
        q: search || undefined,
        limit: LIMIT,
        offset,
      }),
    enabled: !!sid,
    placeholderData: keepPreviousData,
    refetchInterval: tab === "running" ? 15_000 : false,
  });
  if (!store) return <NoOutlet />;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Orders</h1>
        <span className="muted">{store.name}</span>
      </div>
      <div className="filters">
        <div className="seg">
          {TABS.map((t) => (
            <button key={t.id} className={tab === t.id ? "active" : ""} onClick={() => (setTab(t.id), setOffset(0))}>
              {t.label}
            </button>
          ))}
        </div>
        <select value={type} onChange={(e) => (setType(e.target.value as RestaurantOrderType | ""), setOffset(0))} aria-label="Order type">
          <option value="">All types</option>
          {(Object.keys(typeLabel) as RestaurantOrderType[]).map((t) => (
            <option key={t} value={t}>
              {typeLabel[t]}
            </option>
          ))}
        </select>
        {tab !== "running" && (
          <input type="date" value={date} onChange={(e) => (setDate(e.target.value), setOffset(0))} aria-label="Day" />
        )}
        <input className="search" placeholder="Order no., customer or platform ID" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <ErrorBanner error={orders.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Order</th>
            <th>Opened</th>
            <th>Where</th>
            <th>Waiter</th>
            <th>Status</th>
            <th className="num">Total</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {orders.data?.items.map((o) => (
            <tr key={o.id} className="clickable" onClick={() => nav(`/restaurant/order/${o.id}`)} data-testid="order-row">
              <td className="strong">
                {o.orderNo}
                {o.online && (
                  <>
                    {" "}
                    <PlatformBadge platform={o.channel} /> <span className="mono">{o.online.platformOrderId}</span>
                  </>
                )}
              </td>
              <td className="muted small">{dateTime(o.createdAt, store.timezone)}</td>
              <td>
                {typeLabel[o.type]} · {orderPlace(o)}
                {o.covers ? <span className="muted small"> · {o.covers} pax</span> : null}
              </td>
              <td>{o.waiterName}</td>
              <td>
                <OrderStatusBadge order={o} />
                {o.status === "cancelled" && o.cancelReason && <div className="muted small">{o.cancelReason}</div>}
              </td>
              <td className="num strong">{m(o.total)}</td>
              <td className="actions" onClick={(e) => e.stopPropagation()}>
                {(o.status === "paid" || o.status === "billed") && <PrintBillButton order={o} className="small" label="Reprint bill" />}
              </td>
            </tr>
          ))}
          {orders.data?.items.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                {tab === "running" ? "No running orders." : "No orders for this day."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {orders.data && <Pager offset={offset} limit={LIMIT} total={orders.data.total} onChange={setOffset} />}
    </div>
  );
}
