import { parseMoney, toMoneyInput, type BookingSource, type Guest, type Reservation, type ReservationInput } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { api } from "../../lib/api";
import { addDays, nightsBetween } from "../../lib/format";
import { HotelError, sourceLabel, useHotel } from "./common";

const SOURCES = Object.keys(sourceLabel) as BookingSource[];

/** New reservation: dates with live availability per room type, optional room, guest search or a new guest. */
export function NewBooking({ onClose, onCreated }: { onClose: () => void; onCreated: (r: Reservation) => void }) {
  const { sid, today, currency, m } = useHotel();
  const qc = useQueryClient();
  const [arrival, setArrival] = useState(today);
  const [departure, setDeparture] = useState(addDays(today, 1));
  const [typeId, setTypeId] = useState("");
  const [roomId, setRoomId] = useState("");
  const [adults, setAdults] = useState(1);
  const [children, setChildren] = useState(0);
  const [rate, setRate] = useState("");
  const [source, setSource] = useState<BookingSource>("walk_in");
  const [notes, setNotes] = useState("");
  const [guest, setGuest] = useState<Guest | null>(null);
  const [newGuest, setNewGuest] = useState<{ name: string; phone: string; email: string } | null>(null);
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");

  const nights = nightsBetween(arrival, departure);
  const datesOk = nights > 0 && arrival >= today;

  const avail = useQuery({
    queryKey: ["hotel", "availability", sid, arrival, departure],
    queryFn: () => api.hotel.availability(sid, arrival, departure),
    enabled: !!sid && datesOk,
  });
  const rooms = useQuery({ queryKey: ["hotel", "rooms", sid], queryFn: () => api.hotel.rooms(sid), enabled: !!sid });
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const guests = useQuery({
    queryKey: ["hotel", "guests", sid, search],
    queryFn: () => api.hotel.guests(sid, search),
    enabled: !!sid && search.length >= 2 && !guest,
  });

  const type = avail.data?.find((a) => a.roomType.id === typeId)?.roomType;
  // Pick the type's base rate when the type changes; keep guests within its maximums.
  useEffect(() => {
    if (!type) return;
    setRate(toMoneyInput(type.baseRate, currency));
    setAdults((a) => Math.min(Math.max(1, a), type.maxAdults));
    setChildren((c) => Math.min(c, type.maxChildren));
    setRoomId("");
  }, [type?.id]);
  useEffect(() => {
    if (departure <= arrival) setDeparture(addDays(arrival, 1));
    setSource((s) => (s === "walk_in" && arrival !== today ? "phone" : s));
  }, [arrival]);

  const rateMinor = parseMoney(rate, currency);
  const typeRooms = (rooms.data ?? []).filter((r) => r.roomTypeId === typeId && !r.outOfService);
  const guestOk = !!guest || !!newGuest?.name.trim();
  const valid = datesOk && !!type && guestOk && Number.isFinite(rateMinor) && rateMinor >= 0 && adults >= 1;

  const create = useMutation({
    mutationFn: () => {
      const body: ReservationInput = {
        roomTypeId: typeId,
        arrival,
        departure,
        adults,
        children,
        rate: rateMinor,
        source,
      };
      if (roomId) body.roomId = roomId;
      if (notes.trim()) body.notes = notes.trim();
      if (guest) body.guestId = guest.id;
      else if (newGuest)
        body.guest = {
          name: newGuest.name.trim(),
          ...(newGuest.phone.trim() ? { phone: newGuest.phone.trim() } : {}),
          ...(newGuest.email.trim() ? { email: newGuest.email.trim() } : {}),
        };
      return api.hotel.createReservation(sid, body);
    },
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["hotel"] });
      onCreated(r);
    },
  });

  return (
    <Modal
      title="New booking"
      wide
      onClose={onClose}
      footer={
        <>
          {type && datesOk && rateMinor >= 0 && (
            <span className="muted grow">
              {nights} night{nights === 1 ? "" : "s"} × {m(rateMinor)} = <strong>{m(rateMinor * nights)}</strong>
            </span>
          )}
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || create.isPending} onClick={() => create.mutate()}>
            {create.isPending ? "Booking…" : "Book"}
          </button>
        </>
      }
    >
      <div className="grid3">
        <label className="field">
          <span>Arrival</span>
          <input type="date" value={arrival} min={today} onChange={(e) => e.target.value && setArrival(e.target.value)} name="arrival" />
        </label>
        <label className="field">
          <span>Departure</span>
          <input
            type="date"
            value={departure}
            min={addDays(arrival, 1)}
            onChange={(e) => e.target.value && setDeparture(e.target.value)}
            name="departure"
          />
        </label>
        <div className="field">
          <span>Nights</span>
          <div className="strong big-num">{nights > 0 ? nights : "—"}</div>
        </div>
      </div>
      {!datesOk && <div className="banner error">Departure must be after arrival, and arrival today or later.</div>}

      <h3>Room type</h3>
      <HotelError error={avail.error} />
      {avail.isLoading && <p className="muted">Checking availability…</p>}
      <div className="type-cards">
        {avail.data?.map((a) => (
          <button
            key={a.roomType.id}
            type="button"
            className={`type-card${a.roomType.id === typeId ? " active" : ""}`}
            disabled={a.free === 0}
            onClick={() => setTypeId(a.roomType.id)}
            data-testid="type-card"
          >
            <strong>{a.roomType.name}</strong>
            <span>{m(a.roomType.baseRate)} / night</span>
            <span className={a.free === 0 ? "error-text small" : "ok-text small"}>
              {a.free === 0 ? "Full" : `${a.free} of ${a.rooms} free`}
            </span>
            <span className="muted small">
              up to {a.roomType.maxAdults} adult{a.roomType.maxAdults === 1 ? "" : "s"}
              {a.roomType.maxChildren ? `, ${a.roomType.maxChildren} children` : ""}
            </span>
          </button>
        ))}
        {avail.data && avail.data.length === 0 && <p className="muted">No room types yet. A manager adds them in Rooms &amp; rates.</p>}
      </div>

      {type && (
        <div className="grid3">
          <label className="field">
            <span>Room (optional)</span>
            <select value={roomId} onChange={(e) => setRoomId(e.target.value)} name="roomId">
              <option value="">Assign later</option>
              {typeRooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.number}
                  {r.housekeeping === "dirty" ? " (dirty)" : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Adults (max {type.maxAdults})</span>
            <input type="number" min={1} max={type.maxAdults} value={adults} name="adults"
              onChange={(e) => setAdults(Math.min(type.maxAdults, Math.max(1, Number(e.target.value) || 1)))} />
          </label>
          <label className="field">
            <span>Children (max {type.maxChildren})</span>
            <input type="number" min={0} max={type.maxChildren} value={children} name="children"
              onChange={(e) => setChildren(Math.min(type.maxChildren, Math.max(0, Number(e.target.value) || 0)))} />
          </label>
          <label className="field">
            <span>Rate per night</span>
            <input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} name="rate" />
          </label>
          <label className="field">
            <span>Source</span>
            <select value={source} onChange={(e) => setSource(e.target.value as BookingSource)} name="source">
              {SOURCES.map((s) => (
                <option key={s} value={s}>
                  {sourceLabel[s]}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      <h3>Guest</h3>
      {guest ? (
        <div className="row">
          <span className="badge ok">{guest.name}</span>
          <span className="muted small">{[guest.phone, guest.email].filter(Boolean).join(" · ")}</span>
          <button className="small" onClick={() => setGuest(null)}>
            Change
          </button>
        </div>
      ) : newGuest ? (
        <div className="grid3">
          <label className="field">
            <span>Name</span>
            <input value={newGuest.name} onChange={(e) => setNewGuest({ ...newGuest, name: e.target.value })} name="guestName" autoFocus />
          </label>
          <label className="field">
            <span>Phone</span>
            <input value={newGuest.phone} onChange={(e) => setNewGuest({ ...newGuest, phone: e.target.value })} name="guestPhone" />
          </label>
          <label className="field">
            <span>Email</span>
            <input type="email" value={newGuest.email} onChange={(e) => setNewGuest({ ...newGuest, email: e.target.value })} name="guestEmail" />
          </label>
          <button className="small link" onClick={() => setNewGuest(null)}>
            Search existing guests instead
          </button>
        </div>
      ) : (
        <>
          <div className="row">
            <input className="grow" placeholder="Search guests by name, phone or email" value={q} onChange={(e) => setQ(e.target.value)} name="guestSearch" />
            <button onClick={() => setNewGuest({ name: q.trim(), phone: "", email: "" })}>+ New guest</button>
          </div>
          <HotelError error={guests.error} />
          {guests.data && (
            <ul className="list">
              {guests.data.map((g) => (
                <li key={g.id} className="clickable" onClick={() => setGuest(g)}>
                  <strong>{g.name}</strong>
                  <span className="muted small">{[g.phone, g.email].filter(Boolean).join(" · ")}</span>
                </li>
              ))}
              {guests.data.length === 0 && <li className="muted">No guest found. Use “New guest”.</li>}
            </ul>
          )}
        </>
      )}

      <label className="field" style={{ marginTop: 12 }}>
        <span>Notes</span>
        <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Late arrival, extra bed…" />
      </label>
      <HotelError error={create.error} />
    </Modal>
  );
}
