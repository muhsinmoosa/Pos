import type { BoardRoom } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../lib/api";
import { addDays, nightsBetween, shortDay } from "../../lib/format";
import { HotelError, NoProperty, hkLabel, useHotel } from "./common";
import { NewBooking } from "./NewBooking";
import { ReservationDrawer } from "./ReservationDrawer";

/** Room board for a date: who's in, who's arriving and leaving, cleaning status. Click a stay to open it. */
export function FrontDeskPage() {
  const { sid, store, today } = useHotel();
  const qc = useQueryClient();
  const [date, setDate] = useState(today);
  const [open, setOpen] = useState<string | null>(null);
  const [booking, setBooking] = useState(false);
  const board = useQuery({ queryKey: ["hotel", "board", sid, date], queryFn: () => api.hotel.board(sid, date), enabled: !!sid });
  const audit = useMutation({
    mutationFn: () => api.hotel.nightAudit(sid),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["hotel"] }),
  });
  if (!store) return <NoProperty />;

  const rooms = board.data ?? [];
  const counts = {
    occupied: rooms.filter((b) => b.occupant).length,
    arriving: rooms.filter((b) => b.arriving).length,
    departing: rooms.filter((b) => b.departing).length,
    dirty: rooms.filter((b) => b.room.housekeeping === "dirty").length,
  };
  const free = rooms.filter((b) => !b.occupant && !b.room.outOfService).length;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Front desk</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        <button onClick={() => setDate(addDays(date, -1))} aria-label="Previous day">
          ‹
        </button>
        <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Board date" />
        <button onClick={() => setDate(addDays(date, 1))} aria-label="Next day">
          ›
        </button>
        {date !== today && <button onClick={() => setDate(today)}>Today</button>}
        <button onClick={() => audit.mutate()} disabled={audit.isPending} title="Post tonight's room charges for every in-house stay">
          Night audit
        </button>
        <button className="primary" onClick={() => setBooking(true)}>
          + New booking
        </button>
      </div>
      {audit.data && (
        <div className="banner">
          Night audit {shortDay(audit.data.night)}: {audit.data.posted} room charge{audit.data.posted === 1 ? "" : "s"} posted
          {audit.data.pendingArrivals > 0 && `, ${audit.data.pendingArrivals} arrival(s) not checked in yet`}.
        </div>
      )}
      <HotelError error={board.error ?? audit.error} />
      <div className="meta">
        <span>
          <strong>{counts.occupied}</strong> in house
        </span>
        <span>
          <strong>{free}</strong> free
        </span>
        <span>
          <strong>{counts.arriving}</strong> arriving
        </span>
        <span>
          <strong>{counts.departing}</strong> departing
        </span>
        <span>
          <strong>{counts.dirty}</strong> dirty
        </span>
        <span className="legend">
          <i className="hk-dot hk-clean" /> clean <i className="hk-dot hk-inspected" /> inspected <i className="hk-dot hk-dirty" /> dirty
        </span>
      </div>
      {board.isLoading && <p className="muted">Loading…</p>}
      {board.data && rooms.length === 0 && <div className="empty">No rooms yet. Add them in Rooms &amp; rates.</div>}
      <div className="room-grid" data-testid="room-grid">
        {rooms.map((b) => (
          <RoomTile key={b.room.id} b={b} date={date} onOpen={setOpen} />
        ))}
      </div>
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

export function RoomTile({ b, date, onOpen }: { b: BoardRoom; date: string; onOpen?: (reservationId: string) => void }) {
  const { room, occupant, arriving, departing } = b;
  const target = occupant ?? arriving;
  const nightsLeft = occupant ? nightsBetween(date, occupant.departure) : 0;
  const cls = [
    "room-tile",
    `hk-${room.housekeeping}`,
    occupant ? "occupied" : "",
    room.outOfService ? "oos" : "",
    target && onOpen ? "clickable" : "",
  ].join(" ");
  return (
    <div
      className={cls}
      data-testid="room-tile"
      role={target && onOpen ? "button" : undefined}
      tabIndex={target && onOpen ? 0 : undefined}
      onClick={() => target && onOpen?.(target.id)}
      onKeyDown={(e) => e.key === "Enter" && target && onOpen?.(target.id)}
    >
      <div className="row between">
        <span className="room-no">{room.number}</span>
        <span className={`hk-dot hk-${room.housekeeping}`} title={hkLabel[room.housekeeping]} />
      </div>
      <div className="muted small">
        {room.roomTypeName}
        {room.floor ? ` · floor ${room.floor}` : ""}
      </div>
      {room.outOfService && <span className="badge danger small">Out of service</span>}
      {occupant && (
        <div className="occupant">
          <strong>{occupant.guest.name}</strong>
          <div className="small">
            {nightsLeft > 0 ? `${nightsLeft} night${nightsLeft === 1 ? "" : "s"} left` : "Due out"}
          </div>
        </div>
      )}
      {departing && <span className="badge warn small">Departing</span>}
      {arriving && (
        <div
          className="arriving small"
          onClick={(e) => {
            if (!onOpen) return;
            e.stopPropagation();
            onOpen(arriving.id);
          }}
        >
          → <strong>{arriving.guest.name}</strong> arriving
        </div>
      )}
      {!occupant && !arriving && !room.outOfService && <div className="muted small">Free</div>}
    </div>
  );
}
