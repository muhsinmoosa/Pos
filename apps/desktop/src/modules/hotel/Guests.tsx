import type { Guest, GuestInput } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { api } from "../../lib/api";
import { HotelError, NoProperty, useHotel } from "./common";

export function GuestsPage() {
  const { sid, store } = useHotel();
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<Guest | "new" | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const guests = useQuery({
    queryKey: ["hotel", "guests", sid, search],
    queryFn: () => api.hotel.guests(sid, search || undefined),
    enabled: !!sid,
  });
  if (!store) return <NoProperty />;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Guests</h1>
        <div className="spacer" />
        <button className="primary" onClick={() => setEditing("new")}>
          + New guest
        </button>
      </div>
      <div className="filters">
        <input className="search" placeholder="Search name, phone or email" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      </div>
      <HotelError error={guests.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Phone</th>
            <th>Email</th>
            <th>ID</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {guests.data?.map((g) => (
            <tr key={g.id}>
              <td className="strong">{g.name}</td>
              <td>{g.phone}</td>
              <td>{g.email}</td>
              <td className="small">{[g.idType, g.idNumber].filter(Boolean).join(" ")}</td>
              <td className="actions">
                <button className="small" onClick={() => setEditing(g)}>
                  Edit
                </button>
              </td>
            </tr>
          ))}
          {guests.data?.length === 0 && (
            <tr>
              <td colSpan={5} className="empty">
                No guests found.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {editing && <GuestForm guest={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function GuestForm({ guest, onClose }: { guest: Guest | null; onClose: () => void }) {
  const { sid } = useHotel();
  const qc = useQueryClient();
  const [f, setF] = useState<Required<GuestInput>>({
    name: guest?.name ?? "",
    phone: guest?.phone ?? "",
    email: guest?.email ?? "",
    idType: guest?.idType ?? "",
    idNumber: guest?.idNumber ?? "",
    address: guest?.address ?? "",
    notes: guest?.notes ?? "",
  });
  const set = (k: keyof typeof f, v: string) => setF((x) => ({ ...x, [k]: v }));
  const m = useMutation({
    mutationFn: () => {
      const body = { ...f, name: f.name.trim() };
      return guest ? api.hotel.updateGuest(sid, guest.id, body) : api.hotel.createGuest(sid, body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["hotel"] });
      onClose();
    },
  });
  return (
    <Modal
      title={guest ? `Edit ${guest.name}` : "New guest"}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!f.name.trim() || m.isPending} onClick={() => m.mutate()}>
            Save
          </button>
        </>
      }
    >
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          if (f.name.trim()) m.mutate();
        }}
      >
        <label className="field span2">
          <span>Name</span>
          <input value={f.name} onChange={(e) => set("name", e.target.value)} required autoFocus />
        </label>
        <label className="field">
          <span>Phone</span>
          <input value={f.phone} onChange={(e) => set("phone", e.target.value)} />
        </label>
        <label className="field">
          <span>Email</span>
          <input type="email" value={f.email} onChange={(e) => set("email", e.target.value)} />
        </label>
        <label className="field">
          <span>ID type</span>
          <input value={f.idType} onChange={(e) => set("idType", e.target.value)} placeholder="Passport, Aadhaar…" />
        </label>
        <label className="field">
          <span>ID number</span>
          <input value={f.idNumber} onChange={(e) => set("idNumber", e.target.value)} />
        </label>
        <label className="field span2">
          <span>Address</span>
          <input value={f.address} onChange={(e) => set("address", e.target.value)} />
        </label>
        <label className="field span2">
          <span>Notes</span>
          <textarea rows={2} value={f.notes} onChange={(e) => set("notes", e.target.value)} />
        </label>
        <button type="submit" hidden />
      </form>
      <HotelError error={m.error} />
    </Modal>
  );
}
