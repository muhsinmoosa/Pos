import { parseMoney, toMoneyInput, type Room, type RoomInput, type RoomType, type RoomTypeInput } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner, LimitNotice, UsageBadge } from "../../components/Notices";
import { api } from "../../lib/api";
import { pct } from "../../lib/format";
import { NoProperty, hkLabel, useHotel } from "./common";

/** Plan limit on active rooms across the business. */
export const ROOMS_LIMIT = "hotel.rooms";

/** Rooms & rates: room types (business-wide, owners/admins edit) and this property's rooms (managers edit). */
export function RoomsPage() {
  const { store } = useHotel();
  if (!store) return <NoProperty />;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Rooms &amp; rates</h1>
        <span className="muted">{store.name}</span>
      </div>
      <RoomsPanel />
      <RoomTypesPanel />
    </div>
  );
}

function RoomsPanel() {
  const { sid, business, reloadMe } = useHotel();
  const qc = useQueryClient();
  const [showRemoved, setShowRemoved] = useState(false);
  const [editing, setEditing] = useState<Room | "new" | null>(null);
  const rooms = useQuery({ queryKey: ["hotel", "rooms", sid, "all"], queryFn: () => api.hotel.rooms(sid, true), enabled: !!sid });
  const types = useQuery({ queryKey: ["hotel", "roomTypes", business?.id], queryFn: () => api.hotel.roomTypes(business!.id), enabled: !!business });
  const save = useMutation({
    mutationFn: ({ room, patch }: { room: Room; patch: Partial<RoomInput> }) =>
      api.hotel.updateRoom(sid, room.id, { ...toInput(room), ...patch }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["hotel"] });
      void reloadMe();
    },
  });
  const list = (rooms.data ?? []).filter((r) => showRemoved || r.active);

  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="section-head">
        <h2>Rooms</h2>
        {business && <UsageBadge business={business} limit={ROOMS_LIMIT} />}
        <div className="spacer" />
        <label className="check">
          <input type="checkbox" checked={showRemoved} onChange={(e) => setShowRemoved(e.target.checked)} />
          Show removed
        </label>
        <button className="primary" onClick={() => setEditing("new")} disabled={!types.data?.length}
          title={!types.data?.length ? "Add a room type first" : undefined}>
          + Add room
        </button>
      </div>
      {business && <LimitNotice business={business} limit={ROOMS_LIMIT} />}
      <ErrorBanner error={rooms.error ?? save.error} />
      <table className="table compact">
        <thead>
          <tr>
            <th>Number</th>
            <th>Floor</th>
            <th>Type</th>
            <th>Housekeeping</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((r) => (
            <tr key={r.id} className={r.active ? "" : "muted"}>
              <td className="strong">{r.number}</td>
              <td>{r.floor}</td>
              <td>{r.roomTypeName}</td>
              <td>
                <span className={`hk-dot hk-${r.housekeeping}`} /> {hkLabel[r.housekeeping]}
              </td>
              <td>
                {!r.active ? (
                  <span className="badge">Removed</span>
                ) : r.outOfService ? (
                  <span className="badge danger">Out of service</span>
                ) : (
                  <span className="badge ok">In service</span>
                )}
              </td>
              <td className="actions">
                {r.active ? (
                  <>
                    <button className="small" onClick={() => setEditing(r)}>
                      Edit
                    </button>
                    <button className="small" disabled={save.isPending} onClick={() => save.mutate({ room: r, patch: { outOfService: !r.outOfService } })}>
                      {r.outOfService ? "Back in service" : "Out of service"}
                    </button>
                    <button
                      className="small danger"
                      disabled={save.isPending}
                      onClick={() => confirm(`Remove room ${r.number}? Past stays keep it.`) && save.mutate({ room: r, patch: { active: false } })}
                    >
                      Remove
                    </button>
                  </>
                ) : (
                  <button className="small" disabled={save.isPending} onClick={() => save.mutate({ room: r, patch: { active: true } })}>
                    Restore
                  </button>
                )}
              </td>
            </tr>
          ))}
          {rooms.data && list.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No rooms yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {editing && (
        <RoomForm
          room={editing === "new" ? null : editing}
          types={types.data ?? []}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void qc.invalidateQueries({ queryKey: ["hotel"] });
            void reloadMe();
          }}
        />
      )}
    </section>
  );
}

const toInput = (r: Room): RoomInput => ({
  roomTypeId: r.roomTypeId,
  number: r.number,
  floor: r.floor,
  outOfService: r.outOfService,
  notes: r.notes,
  active: r.active,
});

function RoomForm({ room, types, onClose, onSaved }: { room: Room | null; types: RoomType[]; onClose: () => void; onSaved: () => void }) {
  const { sid } = useHotel();
  const [f, setF] = useState<RoomInput>(
    room ? toInput(room) : { roomTypeId: types.find((t) => t.active)?.id ?? "", number: "", floor: "", outOfService: false, notes: "" },
  );
  const m = useMutation({
    mutationFn: () => {
      const body = { ...f, number: f.number.trim(), floor: (f.floor ?? "").trim() };
      return room ? api.hotel.updateRoom(sid, room.id, body) : api.hotel.createRoom(sid, body);
    },
    onSuccess: onSaved,
  });
  const valid = !!f.number.trim() && !!f.roomTypeId;
  return (
    <Modal
      title={room ? `Room ${room.number}` : "Add room"}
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
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) m.mutate();
        }}
      >
        <label className="field">
          <span>Number</span>
          <input value={f.number} onChange={(e) => setF({ ...f, number: e.target.value })} required autoFocus placeholder="101" />
        </label>
        <label className="field">
          <span>Floor</span>
          <input value={f.floor ?? ""} onChange={(e) => setF({ ...f, floor: e.target.value })} placeholder="1" />
        </label>
        <label className="field span2">
          <span>Room type</span>
          <select value={f.roomTypeId} onChange={(e) => setF({ ...f, roomTypeId: e.target.value })}>
            {types
              .filter((t) => t.active || t.id === f.roomTypeId)
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} ({t.code})
                </option>
              ))}
          </select>
        </label>
        <label className="check span2">
          <input type="checkbox" checked={!!f.outOfService} onChange={(e) => setF({ ...f, outOfService: e.target.checked })} />
          Out of service (not sold)
        </label>
        <label className="field span2">
          <span>Notes</span>
          <input value={f.notes ?? ""} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="Sea view, accessible…" />
        </label>
        <button type="submit" hidden />
      </form>
      <ErrorBanner error={m.error} />
    </Modal>
  );
}

/** Room types and base rates (business-wide). Owners/admins edit; others see them read-only. */
export function RoomTypesPanel() {
  const { business, can, m } = useHotel();
  const [editing, setEditing] = useState<RoomType | "new" | null>(null);
  const types = useQuery({ queryKey: ["hotel", "roomTypes", business?.id], queryFn: () => api.hotel.roomTypes(business!.id), enabled: !!business });
  const canEdit = can.admin;
  return (
    <section className="panel">
      <div className="section-head">
        <h2>Room types &amp; rates</h2>
        <span className="muted small">Shared by every property of {business?.name}</span>
        <div className="spacer" />
        {canEdit && (
          <button className="primary" onClick={() => setEditing("new")}>
            + Add room type
          </button>
        )}
      </div>
      {!canEdit && <p className="muted small">Only business owners and admins change room types and rates.</p>}
      <ErrorBanner error={types.error} />
      <table className="table compact">
        <thead>
          <tr>
            <th>Name</th>
            <th>Code</th>
            <th className="num">Base rate</th>
            <th>Max guests</th>
            <th>Tax</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {types.data?.map((t) => (
            <tr key={t.id} className={t.active ? "" : "muted"}>
              <td className="strong">{t.name}</td>
              <td className="mono">{t.code}</td>
              <td className="num">{m(t.baseRate)}</td>
              <td>
                {t.maxAdults} adults{t.maxChildren ? `, ${t.maxChildren} children` : ""}
              </td>
              <td>{pct(t.taxRateBps)}</td>
              <td>{t.active ? <span className="badge ok">Active</span> : <span className="badge">Inactive</span>}</td>
              <td className="actions">
                {canEdit && (
                  <button className="small" onClick={() => setEditing(t)}>
                    Edit
                  </button>
                )}
              </td>
            </tr>
          ))}
          {types.data?.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                No room types yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {editing && <RoomTypeForm type={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
    </section>
  );
}

function RoomTypeForm({ type, onClose }: { type: RoomType | null; onClose: () => void }) {
  const { business, currency } = useHotel();
  const qc = useQueryClient();
  const [f, setF] = useState({
    name: type?.name ?? "",
    code: type?.code ?? "",
    baseRate: type ? toMoneyInput(type.baseRate, currency) : "",
    maxAdults: type?.maxAdults ?? 2,
    maxChildren: type?.maxChildren ?? 1,
    taxPct: type ? String(type.taxRateBps / 100) : "0",
    description: type?.description ?? "",
    active: type?.active ?? true,
  });
  const rate = parseMoney(f.baseRate, currency);
  const bps = Math.round(Number(f.taxPct) * 100);
  const m = useMutation({
    mutationFn: () => {
      const body: RoomTypeInput = {
        name: f.name.trim(),
        code: f.code.trim().toUpperCase(),
        baseRate: rate,
        maxAdults: f.maxAdults,
        maxChildren: f.maxChildren,
        taxRateBps: bps,
        description: f.description,
        active: f.active,
      };
      return type ? api.hotel.updateRoomType(business!.id, type.id, body) : api.hotel.createRoomType(business!.id, body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["hotel"] });
      onClose();
    },
  });
  const valid = !!f.name.trim() && !!f.code.trim() && Number.isFinite(rate) && rate >= 0 && Number.isFinite(bps) && bps >= 0;
  return (
    <Modal
      title={type ? `Edit ${type.name}` : "Add room type"}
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
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) m.mutate();
        }}
      >
        <label className="field">
          <span>Name</span>
          <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required autoFocus placeholder="Deluxe double" />
        </label>
        <label className="field">
          <span>Code</span>
          <input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} maxLength={12} placeholder="DLX" />
        </label>
        <label className="field">
          <span>Base rate per night</span>
          <input inputMode="decimal" value={f.baseRate} onChange={(e) => setF({ ...f, baseRate: e.target.value })} />
        </label>
        <label className="field">
          <span>Tax %</span>
          <input inputMode="decimal" value={f.taxPct} onChange={(e) => setF({ ...f, taxPct: e.target.value })} />
        </label>
        <label className="field">
          <span>Max adults</span>
          <input type="number" min={1} value={f.maxAdults} onChange={(e) => setF({ ...f, maxAdults: Number(e.target.value) })} />
        </label>
        <label className="field">
          <span>Max children</span>
          <input type="number" min={0} value={f.maxChildren} onChange={(e) => setF({ ...f, maxChildren: Number(e.target.value) })} />
        </label>
        <label className="field span2">
          <span>Description</span>
          <input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        </label>
        <label className="check span2">
          <input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />
          Active (offered for new bookings)
        </label>
        <button type="submit" hidden />
      </form>
      <ErrorBanner error={m.error} />
    </Modal>
  );
}
