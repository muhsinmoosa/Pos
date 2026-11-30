import { parseMoney, toMoneyInput, type FolioInput, type PaymentMethod, type Reservation, type ReservationUpdate } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { api, errorMessage } from "../../lib/api";
import { addDays, dateTime, nightsBetween, shortDay } from "../../lib/format";
import { methodLabel } from "../../lib/receipt";
import { HotelError, StatusBadge, checkoutBalance, sourceLabel, useHotel } from "./common";
import { printFolio } from "./folioPrint";

/** Side panel with one reservation: guest, stay, room, status actions and the folio (guest bill). */
export function ReservationDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { sid, store, business, today, m } = useHotel();
  const qc = useQueryClient();
  const key = ["hotel", "reservation", sid, id];
  const res = useQuery({ queryKey: key, queryFn: () => api.hotel.reservation(sid, id), enabled: !!sid });
  const [dialog, setDialog] = useState<null | "checkin" | "assign" | "edit" | "charge" | "payment" | "refund">(null);
  const [payAmount, setPayAmount] = useState<number | null>(null);
  const [checkoutDue, setCheckoutDue] = useState<number | null>(null);
  const [printErr, setPrintErr] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !dialog && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog, onClose]);

  const done = (r: Reservation) => {
    qc.setQueryData(key, r);
    void qc.invalidateQueries({ queryKey: ["hotel"], predicate: (q) => q.queryKey[1] !== "reservation" });
    setDialog(null);
  };
  const action = useMutation({
    mutationFn: (a: "checkout" | "cancel" | "noshow") =>
      a === "checkout" ? api.hotel.checkOut(sid, id) : a === "cancel" ? api.hotel.cancel(sid, id) : api.hotel.noShow(sid, id),
    onSuccess: (r) => {
      setCheckoutDue(null);
      done(r);
    },
    onError: (e) => {
      const bal = checkoutBalance(e);
      if (bal != null) {
        setCheckoutDue(bal);
        void res.refetch();
      }
    },
  });

  const r = res.data;
  const f = r?.folio;
  const balance = f?.balance ?? r?.balance ?? 0;

  return (
    <div className="drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="drawer" role="dialog" aria-label="Reservation">
        <header className="drawer-head">
          <div>
            <h2>{r ? r.guest.name : "Reservation"}</h2>
            {r && (
              <div className="muted small">
                {r.confirmationNo} <StatusBadge status={r.status} />
              </div>
            )}
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <div className="drawer-body">
          <HotelError error={res.error} />
          {!r && res.isLoading && <p className="muted">Loading…</p>}
          {r && (
            <>
              <dl className="kv">
                <dt>Stay</dt>
                <dd>
                  {shortDay(r.arrival)} → {shortDay(r.departure)} · {r.nights} night{r.nights === 1 ? "" : "s"}
                </dd>
                <dt>Room</dt>
                <dd>
                  {r.room ? <strong>{r.room.number}</strong> : <span className="warn-text">Not assigned</span>} · {r.roomType.name}
                </dd>
                <dt>Guests</dt>
                <dd>
                  {r.adults} adult{r.adults === 1 ? "" : "s"}
                  {r.children ? `, ${r.children} child${r.children === 1 ? "" : "ren"}` : ""}
                </dd>
                <dt>Rate</dt>
                <dd>{m(r.rate)} / night</dd>
                <dt>Contact</dt>
                <dd>{[r.guest.phone, r.guest.email].filter(Boolean).join(" · ") || "—"}</dd>
                <dt>Source</dt>
                <dd>{sourceLabel[r.source] ?? r.source}</dd>
                {r.notes && (
                  <>
                    <dt>Notes</dt>
                    <dd className="pre">{r.notes}</dd>
                  </>
                )}
                {r.checkedInAt && (
                  <>
                    <dt>Checked in</dt>
                    <dd>{dateTime(r.checkedInAt, store?.timezone)}</dd>
                  </>
                )}
                {r.checkedOutAt && (
                  <>
                    <dt>Checked out</dt>
                    <dd>{dateTime(r.checkedOutAt, store?.timezone)}</dd>
                  </>
                )}
              </dl>

              <div className="row drawer-actions">
                {r.status === "confirmed" && (
                  <>
                    <button className="primary" onClick={() => setDialog("checkin")} disabled={r.arrival > today}
                      title={r.arrival > today ? `Arrives ${shortDay(r.arrival)}` : undefined}>
                      Check in
                    </button>
                    <button onClick={() => setDialog("assign")}>{r.room ? "Change room" : "Assign room"}</button>
                    <button onClick={() => setDialog("edit")}>Edit</button>
                    {r.arrival <= today && (
                      <button onClick={() => confirm("Mark as no-show? The room is released.") && action.mutate("noshow")}>
                        No-show
                      </button>
                    )}
                    <button className="danger" onClick={() => confirm("Cancel this reservation?") && action.mutate("cancel")}>
                      Cancel booking
                    </button>
                  </>
                )}
                {r.status === "checked_in" && (
                  <>
                    <button className="primary" onClick={() => action.mutate("checkout")} disabled={action.isPending}>
                      Check out
                    </button>
                    <button onClick={() => setDialog("assign")}>Move room</button>
                    <button onClick={() => setDialog("edit")}>Edit</button>
                  </>
                )}
              </div>
              {checkoutDue != null && (
                <div className="banner error" role="alert">
                  {checkoutDue > 0 ? (
                    <>
                      Settle the bill first: the guest owes <strong>{m(checkoutDue)}</strong>.{" "}
                      <button
                        className="small primary"
                        onClick={() => {
                          setPayAmount(checkoutDue);
                          setDialog("payment");
                        }}
                      >
                        Take payment
                      </button>
                    </>
                  ) : checkoutDue < 0 ? (
                    <>
                      The guest has overpaid <strong>{m(-checkoutDue)}</strong>: refund it first.{" "}
                      <button
                        className="small"
                        onClick={() => {
                          setPayAmount(-checkoutDue);
                          setDialog("refund");
                        }}
                      >
                        Refund
                      </button>
                    </>
                  ) : (
                    errorMessage(action.error)
                  )}
                </div>
              )}
              {checkoutDue == null && <HotelError error={action.error} />}

              <section className="folio">
                <div className="row between">
                  <h3>Folio</h3>
                  <div className="row">
                    {(r.status === "confirmed" || r.status === "checked_in") && (
                      <button className="small" onClick={() => setDialog("charge")} disabled={r.status !== "checked_in"}
                        title={r.status !== "checked_in" ? "Charges are added while the guest is in house" : undefined}>
                        Add charge
                      </button>
                    )}
                    {(r.status === "confirmed" || r.status === "checked_in" || balance > 0) && (
                      <button
                        className="small"
                        onClick={() => {
                          setPayAmount(null);
                          setDialog("payment");
                        }}
                      >
                        Take payment
                      </button>
                    )}
                    {balance < 0 && (
                      <button
                        className="small"
                        onClick={() => {
                          setPayAmount(-balance);
                          setDialog("refund");
                        }}
                      >
                        Refund
                      </button>
                    )}
                    {store && (
                      <button
                        className="small"
                        onClick={() => {
                          setPrintErr(null);
                          printFolio(r, store, business).catch((e) => setPrintErr(errorMessage(e)));
                        }}
                      >
                        {r.status === "checked_out" ? "Print invoice" : "Print folio"}
                      </button>
                    )}
                  </div>
                </div>
                {printErr && <div className="error-text">{printErr}</div>}
                <table className="table compact">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Description</th>
                      <th className="num">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {f?.entries.map((e) => (
                      <tr key={e.id}>
                        <td className="small">{e.night ? shortDay(e.night) : dateTime(e.createdAt, store?.timezone)}</td>
                        <td>
                          {e.kind === "payment" || e.kind === "refund" ? (
                            <>
                              {e.kind === "payment" ? "Payment" : "Refund"} · {e.method ? methodLabel[e.method] : ""}
                              {e.reference && <span className="muted small"> {e.reference}</span>}
                            </>
                          ) : (
                            e.description || (e.kind === "room" ? "Room" : "Charge")
                          )}
                          {e.tax > 0 && <span className="muted small"> (tax {m(e.tax)})</span>}
                        </td>
                        <td className={`num ${e.kind === "payment" ? "ok-text" : e.kind === "refund" ? "warn-text" : ""}`}>
                          {e.kind === "payment" ? "−" : ""}
                          {m(e.amount)}
                        </td>
                      </tr>
                    ))}
                    {f && f.entries.length === 0 && (
                      <tr>
                        <td colSpan={3} className="empty">
                          Nothing posted yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
                {f && (
                  <dl className="totals">
                    <dt>Charges</dt>
                    <dd>{m(f.charges)}</dd>
                    <dt>Tax{business?.pricesIncludeTax ? " (incl.)" : ""}</dt>
                    <dd>{m(f.tax)}</dd>
                    <dt>Payments</dt>
                    <dd>−{m(f.payments)}</dd>
                    {f.refunds > 0 && (
                      <>
                        <dt>Refunds</dt>
                        <dd>{m(f.refunds)}</dd>
                      </>
                    )}
                    <dt className="grand">Balance</dt>
                    <dd className={`grand ${f.balance > 0 ? "error-text" : f.balance < 0 ? "warn-text" : "ok-text"}`}>{m(f.balance)}</dd>
                    {(r.status === "confirmed" || r.status === "checked_in") && (
                      <>
                        <dt>Due at check-out</dt>
                        <dd className="strong">{m(f.dueAtCheckout)}</dd>
                      </>
                    )}
                    {f.unpostedNights > 0 && (
                      <>
                        <dt className="small">Nights not posted yet</dt>
                        <dd className="small">
                          {f.unpostedNights} · {m(f.unpostedRoomCharges)}
                        </dd>
                      </>
                    )}
                  </dl>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
      {r && dialog === "checkin" && <RoomDialog mode="checkin" r={r} onClose={() => setDialog(null)} onDone={done} />}
      {r && dialog === "assign" && <RoomDialog mode="assign" r={r} onClose={() => setDialog(null)} onDone={done} />}
      {r && dialog === "edit" && <EditDialog r={r} onClose={() => setDialog(null)} onDone={done} />}
      {r && (dialog === "charge" || dialog === "payment" || dialog === "refund") && (
        <FolioDialog
          kind={dialog}
          r={r}
          initial={dialog === "payment" ? payAmount ?? Math.max(0, f?.dueAtCheckout ?? balance) : dialog === "refund" ? payAmount ?? -balance : 0}
          onClose={() => setDialog(null)}
          onDone={(x) => {
            setCheckoutDue(null);
            done(x);
          }}
        />
      )}
    </div>
  );
}

/** Pick a room: assign / move (assignRoom) or check in (checkIn with the room). */
function RoomDialog({
  mode,
  r,
  onClose,
  onDone,
}: {
  mode: "checkin" | "assign";
  r: Reservation;
  onClose: () => void;
  onDone: (r: Reservation) => void;
}) {
  const { sid } = useHotel();
  const rooms = useQuery({ queryKey: ["hotel", "rooms", sid], queryFn: () => api.hotel.rooms(sid) });
  const [roomId, setRoomId] = useState(r.room?.id ?? "");
  const [otherTypes, setOtherTypes] = useState(false);
  const m = useMutation({
    mutationFn: () =>
      mode === "checkin"
        ? api.hotel.checkIn(sid, r.id, roomId && roomId !== r.room?.id ? roomId : undefined)
        : api.hotel.assignRoom(sid, r.id, roomId),
    onSuccess: onDone,
  });
  const list = (rooms.data ?? []).filter((x) => !x.outOfService && (otherTypes || x.roomTypeId === r.roomType.id));
  const chosen = rooms.data?.find((x) => x.id === roomId);
  const title = mode === "checkin" ? `Check in ${r.guest.name}` : r.status === "checked_in" ? "Move room" : "Assign room";
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Close</button>
          <button className="primary" disabled={!roomId || m.isPending} onClick={() => m.mutate()}>
            {mode === "checkin" ? "Check in" : "Save"}
          </button>
        </>
      }
    >
      <p className="muted small">
        {r.roomType.name} · {shortDay(r.arrival)} → {shortDay(r.departure)}. A room of another type moves the stay to that
        type at the same rate.
      </p>
      <label className="check">
        <input type="checkbox" checked={otherTypes} onChange={(e) => setOtherTypes(e.target.checked)} />
        Show rooms of other types
      </label>
      <div className="room-picker">
        {list.map((x) => (
          <button
            key={x.id}
            type="button"
            className={`room-chip hk-${x.housekeeping}${x.id === roomId ? " active" : ""}`}
            onClick={() => setRoomId(x.id)}
          >
            <strong>{x.number}</strong>
            <span className="small">{x.roomTypeName}</span>
            <span className="small">{x.housekeeping}</span>
          </button>
        ))}
        {rooms.data && list.length === 0 && <p className="muted">No rooms of this type.</p>}
      </div>
      {mode === "checkin" && chosen && chosen.housekeeping === "dirty" && (
        <div className="banner">Room {chosen.number} is marked dirty.</div>
      )}
      <HotelError error={m.error ?? rooms.error} />
    </Modal>
  );
}

function EditDialog({ r, onClose, onDone }: { r: Reservation; onClose: () => void; onDone: (r: Reservation) => void }) {
  const { sid, bid, currency, today } = useHotel();
  const inHouse = r.status === "checked_in";
  const types = useQuery({ queryKey: ["hotel", "roomTypes", bid], queryFn: () => api.hotel.roomTypes(bid), enabled: !inHouse });
  const [f, setF] = useState({
    roomTypeId: r.roomType.id,
    arrival: r.arrival,
    departure: r.departure,
    adults: r.adults,
    children: r.children,
    rate: toMoneyInput(r.rate, currency),
    notes: r.notes,
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const type = types.data?.find((t) => t.id === f.roomTypeId);
  const rate = parseMoney(f.rate, currency);
  const m = useMutation({
    mutationFn: () => {
      const body: ReservationUpdate = {
        departure: f.departure,
        adults: f.adults,
        children: f.children,
        rate,
        notes: f.notes,
      };
      if (!inHouse) {
        body.arrival = f.arrival;
        body.roomTypeId = f.roomTypeId;
      }
      return api.hotel.updateReservation(sid, r.id, body);
    },
    onSuccess: onDone,
  });
  const nights = nightsBetween(f.arrival, f.departure);
  const valid = nights > 0 && Number.isFinite(rate) && rate >= 0 && f.adults >= 1;
  return (
    <Modal
      title={`Edit ${r.confirmationNo}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || m.isPending} onClick={() => m.mutate()}>
            Save
          </button>
        </>
      }
    >
      {inHouse && <div className="banner">The guest is in house: only the departure, guests, rate and notes can change.</div>}
      <div className="form-grid">
        <label className="field">
          <span>Arrival</span>
          <input type="date" value={f.arrival} min={today} disabled={inHouse} onChange={(e) => set("arrival", e.target.value)} />
        </label>
        <label className="field">
          <span>Departure ({nights > 0 ? `${nights} night${nights === 1 ? "" : "s"}` : "after arrival"})</span>
          <input
            type="date"
            value={f.departure}
            min={addDays(f.arrival > today ? f.arrival : today, inHouse ? 0 : 1)}
            onChange={(e) => set("departure", e.target.value)}
          />
        </label>
        {!inHouse && (
          <label className="field span2">
            <span>Room type</span>
            <select value={f.roomTypeId} onChange={(e) => set("roomTypeId", e.target.value)}>
              {(types.data ?? [{ id: r.roomType.id, name: r.roomType.name, active: true }])
                .filter((t) => t.active || t.id === r.roomType.id)
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>Adults{type ? ` (max ${type.maxAdults})` : ""}</span>
          <input type="number" min={1} max={type?.maxAdults ?? 20} value={f.adults} onChange={(e) => set("adults", Number(e.target.value))} />
        </label>
        <label className="field">
          <span>Children{type ? ` (max ${type.maxChildren})` : ""}</span>
          <input type="number" min={0} max={type?.maxChildren ?? 20} value={f.children} onChange={(e) => set("children", Number(e.target.value))} />
        </label>
        <label className="field">
          <span>Rate per night</span>
          <input inputMode="decimal" value={f.rate} onChange={(e) => set("rate", e.target.value)} />
        </label>
        <label className="field span2">
          <span>Notes</span>
          <textarea rows={2} value={f.notes} onChange={(e) => set("notes", e.target.value)} />
        </label>
      </div>
      <HotelError error={m.error} />
    </Modal>
  );
}

const METHODS: PaymentMethod[] = ["cash", "card", "upi", "other"];

function FolioDialog({
  kind,
  r,
  initial,
  onClose,
  onDone,
}: {
  kind: "charge" | "payment" | "refund";
  r: Reservation;
  initial: number;
  onClose: () => void;
  onDone: (r: Reservation) => void;
}) {
  const { sid, currency, m: fmt } = useHotel();
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState(initial > 0 ? toMoneyInput(initial, currency) : "");
  const [taxPct, setTaxPct] = useState("0");
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [reference, setReference] = useState("");
  const minor = parseMoney(amount, currency);
  const bps = Math.round(Number(taxPct) * 100);
  const m = useMutation({
    mutationFn: () => {
      const e: FolioInput =
        kind === "charge"
          ? { kind, description: description.trim(), amount: minor, taxRateBps: bps }
          : { kind, method, amount: minor, reference: reference.trim() || undefined };
      return api.hotel.post(sid, r.id, e);
    },
    onSuccess: onDone,
  });
  const valid =
    Number.isFinite(minor) && minor > 0 && (kind !== "charge" || (description.trim() !== "" && Number.isFinite(bps) && bps >= 0));
  const title = kind === "charge" ? "Add charge" : kind === "payment" ? "Take payment" : "Refund";
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || m.isPending} onClick={() => m.mutate()}>
            {title}
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) m.mutate();
        }}
      >
        <p className="muted small">
          {r.guest.name} · {r.confirmationNo} · balance {fmt(r.folio?.balance ?? r.balance)}
        </p>
        {kind === "charge" ? (
          <>
            <label className="field">
              <span>Description</span>
              <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Minibar, laundry, dinner…" autoFocus />
            </label>
            <div className="grid2">
              <label className="field">
                <span>Amount</span>
                <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </label>
              <label className="field">
                <span>Tax %</span>
                <input inputMode="decimal" value={taxPct} onChange={(e) => setTaxPct(e.target.value)} />
              </label>
            </div>
          </>
        ) : (
          <>
            <div className="seg">
              {METHODS.map((x) => (
                <button key={x} type="button" className={method === x ? "active" : ""} onClick={() => setMethod(x)}>
                  {methodLabel[x]}
                </button>
              ))}
            </div>
            <div className="grid2">
              <label className="field">
                <span>Amount</span>
                <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
              </label>
              <label className="field">
                <span>Reference</span>
                <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Card slip, UPI ref…" />
              </label>
            </div>
          </>
        )}
        <button type="submit" hidden />
      </form>
      <HotelError error={m.error} />
    </Modal>
  );
}
