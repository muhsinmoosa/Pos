import type { ReservationStatus } from "@pos/api-client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pager } from "../../components/Pager";
import { api } from "../../lib/api";
import { shortDay } from "../../lib/format";
import { HotelError, NoProperty, StatusBadge, useHotel } from "./common";
import { NewBooking } from "./NewBooking";
import { ReservationDrawer } from "./ReservationDrawer";

type Tab = "arrivals" | "inhouse" | "departures" | "all";
const TABS: { id: Tab; label: string }[] = [
  { id: "arrivals", label: "Arrivals today" },
  { id: "inhouse", label: "In house" },
  { id: "departures", label: "Departures today" },
  { id: "all", label: "All / search" },
];
const LIMIT = 50;

export function ReservationsPage() {
  const { sid, store, today, m } = useHotel();
  const [tab, setTab] = useState<Tab>("arrivals");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<ReservationStatus | "">("");
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [booking, setBooking] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(q.trim());
      setOffset(0);
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const query =
    tab === "arrivals"
      ? { arriving: today, status: "confirmed" as const }
      : tab === "inhouse"
        ? { status: "checked_in" as const }
        : tab === "departures"
          ? { leaving: today, status: "checked_in" as const }
          : { q: search || undefined, status: status || undefined };
  const list = useQuery({
    queryKey: ["hotel", "reservations", sid, tab, query, offset],
    queryFn: () => api.hotel.reservations(sid, { ...query, limit: LIMIT, offset }),
    enabled: !!sid,
    placeholderData: keepPreviousData,
  });
  if (!store) return <NoProperty />;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Reservations</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        <button className="primary" onClick={() => setBooking(true)}>
          + New booking
        </button>
      </div>
      <div className="seg">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={tab === t.id ? "active" : ""}
            onClick={() => {
              setTab(t.id);
              setOffset(0);
            }}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === "all" && (
        <div className="filters">
          <input className="search" placeholder="Guest name, phone or booking number" value={q} onChange={(e) => setQ(e.target.value)} />
          <select value={status} onChange={(e) => (setStatus(e.target.value as ReservationStatus | ""), setOffset(0))}>
            <option value="">Any status</option>
            <option value="confirmed">Confirmed</option>
            <option value="checked_in">In house</option>
            <option value="checked_out">Checked out</option>
            <option value="cancelled">Cancelled</option>
            <option value="no_show">No-show</option>
          </select>
        </div>
      )}
      <HotelError error={list.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Booking</th>
            <th>Guest</th>
            <th>Stay</th>
            <th>Room</th>
            <th>Status</th>
            <th className="num">Balance</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.items.map((r) => (
            <tr key={r.id} className="clickable" onClick={() => setOpen(r.id)}>
              <td className="mono">{r.confirmationNo}</td>
              <td>
                <div className="strong">{r.guest.name}</div>
                <div className="muted small">{r.guest.phone}</div>
              </td>
              <td>
                {shortDay(r.arrival)} → {shortDay(r.departure)}
                <div className="muted small">
                  {r.nights} night{r.nights === 1 ? "" : "s"} · {m(r.rate)}
                </div>
              </td>
              <td>
                {r.room ? <strong>{r.room.number}</strong> : <span className="warn-text">—</span>}
                <div className="muted small">{r.roomType.name}</div>
              </td>
              <td>
                <StatusBadge status={r.status} />
              </td>
              <td className={`num ${r.balance > 0 ? "error-text" : ""}`}>{m(r.balance)}</td>
            </tr>
          ))}
          {list.data?.items.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                Nothing here.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {list.data && <Pager offset={offset} limit={LIMIT} total={list.data.total} onChange={setOffset} />}
      {open && <ReservationDrawer id={open} onClose={() => setOpen(null)} />}
      {booking && (
        <NewBooking
          onClose={() => setBooking(false)}
          onCreated={(r) => {
            setBooking(false);
            setOpen(r.id);
          }}
        />
      )}
    </div>
  );
}
