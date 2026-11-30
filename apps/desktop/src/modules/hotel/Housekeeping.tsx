import type { BoardRoom, Housekeeping } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../lib/api";
import { HotelError, NoProperty, hkLabel, useHotel } from "./common";

const STATUSES: Housekeeping[] = ["dirty", "clean", "inspected"];

/** Cleaning status of every room (housekeepers and the front desk). */
export function HousekeepingPage() {
  const { sid, store, today } = useHotel();
  const qc = useQueryClient();
  const [dirtyOnly, setDirtyOnly] = useState(false);
  const key = ["hotel", "board", sid, today];
  const board = useQuery({ queryKey: key, queryFn: () => api.hotel.board(sid, today), enabled: !!sid, refetchInterval: 60_000 });
  const set = useMutation({
    mutationFn: ({ roomId, status }: { roomId: string; status: Housekeeping }) => api.hotel.setHousekeeping(sid, roomId, status),
    onSuccess: (room) => {
      qc.setQueryData<BoardRoom[]>(key, (cur) => cur?.map((b) => (b.room.id === room.id ? { ...b, room } : b)));
      void qc.invalidateQueries({ queryKey: ["hotel"] });
    },
  });
  if (!store) return <NoProperty />;
  const rows = (board.data ?? []).filter((b) => !dirtyOnly || b.room.housekeeping === "dirty");
  const dirty = (board.data ?? []).filter((b) => b.room.housekeeping === "dirty").length;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Housekeeping</h1>
        <span className="muted">{store.name}</span>
        <div className="spacer" />
        <label className="check">
          <input type="checkbox" checked={dirtyOnly} onChange={(e) => setDirtyOnly(e.target.checked)} />
          Dirty only ({dirty})
        </label>
      </div>
      <HotelError error={board.error ?? set.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Room</th>
            <th>Type</th>
            <th>Today</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((b) => (
            <tr key={b.room.id}>
              <td>
                <strong className="room-no">{b.room.number}</strong>
                {b.room.floor && <span className="muted small"> · floor {b.room.floor}</span>}
              </td>
              <td>{b.room.roomTypeName}</td>
              <td className="small">
                {b.room.outOfService && <span className="badge danger small">Out of service</span>}
                {b.occupant && <span className="badge small">Occupied</span>}
                {b.departing && <span className="badge warn small">Departing</span>}
                {b.arriving && <span className="badge ok small">Arrival</span>}
                {!b.occupant && !b.arriving && !b.room.outOfService && <span className="muted">Vacant</span>}
              </td>
              <td>
                <div className="seg hk-seg">
                  {STATUSES.map((s) => (
                    <button
                      key={s}
                      className={`hk-btn hk-${s}${b.room.housekeeping === s ? " active" : ""}`}
                      disabled={set.isPending || b.room.housekeeping === s}
                      onClick={() => set.mutate({ roomId: b.room.id, status: s })}
                    >
                      {hkLabel[s]}
                    </button>
                  ))}
                </div>
              </td>
            </tr>
          ))}
          {board.data && rows.length === 0 && (
            <tr>
              <td colSpan={4} className="empty">
                {dirtyOnly ? "No dirty rooms." : "No rooms yet."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
