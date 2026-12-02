import type { FloorTable, Reservation, ReservationInput, ReservationStatus } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { isoDate } from "../../lib/format";
import { NoOutlet, useOutlet } from "./common";

const statusLabel: Record<ReservationStatus, string> = {
  booked: "Booked",
  waiting: "Waiting",
  seated: "Seated",
  cancelled: "Cancelled",
  no_show: "No-show",
};
const statusTone: Record<ReservationStatus, string> = { booked: "", waiting: "warn", seated: "ok", cancelled: "danger", no_show: "danger" };
const live = (r: Reservation) => r.status === "booked" || r.status === "waiting";

/** "19:30" in the outlet's time zone. */
const timeOf = (iso: string, tz?: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: tz });

/** The fields an update sends back (the server replaces them all), with a new status. */
const inputOf = (r: Reservation, status?: ReservationStatus): ReservationInput => ({
  kind: r.kind,
  name: r.name,
  phone: r.phone,
  partySize: r.partySize,
  reservedFor: r.reservedFor ?? undefined,
  quotedWait: r.quotedWait ?? undefined,
  tableId: r.tableId ?? undefined,
  notes: r.notes,
  status,
});

/** Waiters, billers, managers: a day's reservations and the walk-in waitlist; seat a party on a free table. */
export function ReservationsPage() {
  const { sid, store, today, tz } = useOutlet();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [date, setDate] = useState(today);
  const [all, setAll] = useState(false);
  const [edit, setEdit] = useState<Reservation | "reservation" | "waitlist" | null>(null);
  const [seat, setSeat] = useState<Reservation | null>(null);
  const list = useQuery({
    queryKey: ["restaurant", "reservations", sid, date, all],
    queryFn: () => api.restaurant.reservations(sid, { date, active: !all || undefined }),
    enabled: !!sid,
    refetchInterval: 30_000,
  });
  const floor = useQuery({ queryKey: ["restaurant", "floor", sid], queryFn: () => api.restaurant.floor(sid), enabled: !!sid });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["restaurant", "reservations", sid] });
  const setStatus = useMutation({
    mutationFn: (v: { r: Reservation; status: ReservationStatus }) => api.restaurant.updateReservation(sid, v.r.id, inputOf(v.r, v.status)),
    onSuccess: refresh,
  });
  if (!store) return <NoOutlet />;

  const rows = list.data ?? [];
  const booked = rows.filter((r) => r.kind === "reservation").sort((a, b) => (a.reservedFor ?? "").localeCompare(b.reservedFor ?? ""));
  const waiting = rows.filter((r) => r.kind === "waitlist").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const actions = (r: Reservation) =>
    live(r) ? (
      <>
        <button className="small primary" onClick={() => setSeat(r)}>
          Seat
        </button>
        <button className="small" onClick={() => setEdit(r)}>
          Edit
        </button>
        {r.kind === "reservation" && (
          <button className="small" disabled={setStatus.isPending} onClick={() => confirm(`Mark ${r.name} as a no-show?`) && setStatus.mutate({ r, status: "no_show" })}>
            No-show
          </button>
        )}
        <button className="small danger" disabled={setStatus.isPending} onClick={() => confirm(`Cancel ${r.name}?`) && setStatus.mutate({ r, status: "cancelled" })}>
          Cancel
        </button>
      </>
    ) : r.orderId ? (
      <button className="small" onClick={() => nav(`/restaurant/order/${r.orderId}`)}>
        Open order
      </button>
    ) : null;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Reservations</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Day" />
        {date !== today && <button onClick={() => setDate(today)}>Today</button>}
        <label className="check">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          Show seated, cancelled and no-shows
        </label>
        <button className="primary" onClick={() => setEdit("reservation")}>
          + Reservation
        </button>
        <button onClick={() => setEdit("waitlist")}>+ Waitlist</button>
      </div>
      <ErrorBanner error={list.error ?? setStatus.error} />
      {list.isLoading && <p className="muted">Loading…</p>}
      <section className="panel">
        <h2>Reservations</h2>
        <table className="table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Name</th>
              <th className="num">Party</th>
              <th>Table</th>
              <th>Notes</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {booked.map((r) => (
              <tr key={r.id} className={live(r) ? "" : "muted"}>
                <td className="strong">{r.reservedFor ? timeOf(r.reservedFor, tz) : "—"}</td>
                <td>
                  {r.name}
                  {r.phone && <div className="muted small">{r.phone}</div>}
                </td>
                <td className="num">{r.partySize}</td>
                <td>{r.tableName ?? <span className="muted">any</span>}</td>
                <td className="muted">{r.notes}</td>
                <td>
                  <span className={`badge ${statusTone[r.status]}`}>{statusLabel[r.status]}</span>
                </td>
                <td className="actions">{actions(r)}</td>
              </tr>
            ))}
            {list.data && booked.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  No reservations for this day.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
      <section className="panel" style={{ marginTop: 16 }}>
        <h2>Waitlist</h2>
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th className="num">Party</th>
              <th className="num">Waited</th>
              <th className="num">Quoted</th>
              <th>Notes</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {waiting.map((r) => {
              const late = live(r) && r.quotedWait != null && r.waiting > r.quotedWait;
              return (
                <tr key={r.id} className={live(r) ? "" : "muted"}>
                  <td className="strong">
                    {r.name}
                    {r.phone && <div className="muted small">{r.phone}</div>}
                  </td>
                  <td className="num">{r.partySize}</td>
                  <td className={`num strong ${late ? "error-text" : ""}`}>{live(r) ? `${r.waiting} min` : "—"}</td>
                  <td className="num">{r.quotedWait != null ? `${r.quotedWait} min` : "—"}</td>
                  <td className="muted">{r.notes}</td>
                  <td>
                    <span className={`badge ${statusTone[r.status]}`}>{statusLabel[r.status]}</span>
                  </td>
                  <td className="actions">{actions(r)}</td>
                </tr>
              );
            })}
            {list.data && waiting.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  Nobody waiting.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
      {edit && (
        <ReservationEditor
          r={typeof edit === "string" ? null : edit}
          kind={typeof edit === "string" ? edit : edit.kind}
          date={date}
          tables={floor.data ?? []}
          onClose={() => setEdit(null)}
          onSaved={refresh}
        />
      )}
      {seat && (
        <SeatDialog
          r={seat}
          tables={floor.data ?? []}
          onClose={() => setSeat(null)}
          onSeated={(orderId) => {
            refresh();
            void qc.invalidateQueries({ queryKey: ["restaurant", "floor", sid] });
            setSeat(null);
            if (orderId) nav(`/restaurant/order/${orderId}`);
          }}
        />
      )}
    </div>
  );
}

/** "HH:MM" on this computer's clock. */
const localTime = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

function ReservationEditor({
  r,
  kind,
  date,
  tables,
  onClose,
  onSaved,
}: {
  r: Reservation | null;
  kind: "reservation" | "waitlist";
  date: string;
  tables: FloorTable[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { sid } = useOutlet();
  const at = r?.reservedFor ? new Date(r.reservedFor) : null;
  const [name, setName] = useState(r?.name ?? "");
  const [phone, setPhone] = useState(r?.phone ?? "");
  const [party, setParty] = useState(String(r?.partySize ?? 2));
  const [day, setDay] = useState(at ? isoDate(at) : date);
  const [time, setTime] = useState(at ? localTime(at) : "19:00");
  const [quoted, setQuoted] = useState(r?.quotedWait != null ? String(r.quotedWait) : "15");
  const [tableId, setTableId] = useState(r?.tableId ?? "");
  const [notes, setNotes] = useState(r?.notes ?? "");
  const n = Number(party);
  const q = Number(quoted);
  // Date and time are read on this computer's clock (the outlet's).
  const when = kind === "reservation" && day && time ? new Date(`${day}T${time}`) : null;
  const valid =
    name.trim() &&
    Number.isInteger(n) &&
    n >= 1 &&
    n <= 200 &&
    (kind === "reservation" ? !!when && !Number.isNaN(when.getTime()) : quoted.trim() === "" || (Number.isInteger(q) && q >= 0 && q <= 600));
  const save = useMutation({
    mutationFn: () => {
      const body: ReservationInput = {
        kind,
        name: name.trim(),
        phone: phone.trim(),
        partySize: n,
        notes: notes.trim(),
        ...(kind === "reservation" ? { reservedFor: when!.toISOString(), tableId: tableId || undefined } : quoted.trim() ? { quotedWait: q } : {}),
      };
      return r ? api.restaurant.updateReservation(sid, r.id, body) : api.restaurant.createReservation(sid, body);
    },
    onSuccess: () => {
      onSaved();
      onClose();
    },
  });
  return (
    <Modal
      title={r ? `Edit ${r.name}` : kind === "reservation" ? "New reservation" : "Add to waitlist"}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
            Save
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save.mutate();
        }}
      >
        <div className="grid2">
          <label className="field">
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={120} />
          </label>
          <label className="field">
            <span>Phone (optional)</span>
            <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" maxLength={40} />
          </label>
        </div>
        <div className="grid3">
          <label className="field">
            <span>Party size</span>
            <input value={party} onChange={(e) => setParty(e.target.value)} inputMode="numeric" className={Number.isInteger(n) && n >= 1 ? "" : "invalid"} />
          </label>
          {kind === "reservation" ? (
            <>
              <label className="field">
                <span>Date</span>
                <input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
              </label>
              <label className="field">
                <span>Time</span>
                <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
              </label>
            </>
          ) : (
            <label className="field">
              <span>Quoted wait (minutes)</span>
              <input value={quoted} onChange={(e) => setQuoted(e.target.value)} inputMode="numeric" />
            </label>
          )}
        </div>
        {kind === "reservation" && (
          <label className="field">
            <span>Table (optional)</span>
            <select value={tableId} onChange={(e) => setTableId(e.target.value)}>
              <option value="">— any —</option>
              {tables
                .filter((t) => t.table.active)
                .map((t) => (
                  <option key={t.table.id} value={t.table.id}>
                    {t.table.name} ({t.table.seats} seats{t.table.area ? ` · ${t.table.area}` : ""})
                  </option>
                ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>Notes (optional)</span>
          <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} placeholder="Birthday, high chair, window seat…" />
        </label>
        <button type="submit" hidden />
      </form>
      <ErrorBanner error={save.error} />
    </Modal>
  );
}

/** Pick a free table; seating opens a dine-in order on it. */
function SeatDialog({ r, tables, onClose, onSeated }: { r: Reservation; tables: FloorTable[]; onClose: () => void; onSeated: (orderId: string | null) => void }) {
  const { sid } = useOutlet();
  const free = tables.filter((t) => t.table.active && !t.order);
  const [tableId, setTableId] = useState(free.some((t) => t.table.id === r.tableId) ? r.tableId! : "");
  const seat = useMutation({ mutationFn: () => api.restaurant.seatReservation(sid, r.id, tableId), onSuccess: (x) => onSeated(x.orderId) });
  return (
    <Modal
      title={`Seat ${r.name} (${r.partySize})`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!tableId || seat.isPending} onClick={() => seat.mutate()}>
            Seat
          </button>
        </>
      }
    >
      {r.tableName && !free.some((t) => t.table.id === r.tableId) && <p className="warn-text">Reserved table {r.tableName} is busy; choose another.</p>}
      {free.length === 0 ? (
        <p className="muted">No free tables right now.</p>
      ) : (
        <div className="table-grid">
          {free.map((t) => (
            <button key={t.table.id} className="table-tile free"
              style={tableId === t.table.id ? { outline: "2px solid var(--primary)" } : undefined}
              onClick={() => setTableId(t.table.id)} aria-pressed={tableId === t.table.id}>
              <div className="row between">
                <span className="table-name">{t.table.name}</span>
                <span className={`small ${t.table.seats && t.table.seats < r.partySize ? "warn-text" : "muted"}`}>{t.table.seats} seats</span>
              </div>
              <div className="muted small">{t.table.area}</div>
            </button>
          ))}
        </div>
      )}
      <ErrorBanner error={seat.error} />
    </Modal>
  );
}
