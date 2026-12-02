import type { Supplier, SupplierInput } from "@pos/api-client";
import { parseMoney } from "@pos/api-client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../components/Modal";
import { ErrorBanner } from "../components/Notices";
import { Pager } from "../components/Pager";
import { api } from "../lib/api";
import { dateTime, money } from "../lib/format";
import { useSession } from "../lib/session";
import { methodName, PAY_METHODS } from "./Customers";

const PAGE = 50;

/** Suppliers shared by every module: what the business owes them, their ledger, and paying them. */
export function SuppliersPage() {
  const { business, currency } = useSession();
  const bid = business!.id;
  const [q, setQ] = useState("");
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState<Supplier | "new" | null>(null);
  const [open, setOpen] = useState<Supplier | null>(null);
  const list = useQuery({ queryKey: ["suppliers", bid, q, offset], queryFn: () => api.suppliers(bid, { q, limit: PAGE, offset }) });
  return (
    <div className="page">
      <div className="page-head">
        <h1>Suppliers</h1>
        <div className="spacer" />
        <button className="primary" onClick={() => setEditing("new")}>
          + New supplier
        </button>
      </div>
      <div className="filters">
        <input className="search" placeholder="Search name, phone or tax ID" value={q} onChange={(e) => (setQ(e.target.value), setOffset(0))} />
      </div>
      <ErrorBanner error={list.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Phone</th>
            <th>{business?.taxIdLabel || "Tax ID"}</th>
            <th className="num">We owe</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.items.map((s) => (
            <tr key={s.id} className="clickable" onClick={() => setOpen(s)}>
              <td className="strong">{s.name}</td>
              <td>{s.phone}</td>
              <td className="mono">{s.taxId}</td>
              <td className={`num ${s.balance > 0 ? "strong" : "muted"}`}>{money(s.balance, currency)}</td>
            </tr>
          ))}
          {list.data?.items.length === 0 && (
            <tr>
              <td colSpan={4} className="empty">
                No suppliers yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {list.data && <Pager offset={offset} limit={PAGE} total={list.data.total} onChange={setOffset} />}
      {editing && (
        <SupplierForm
          supplier={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(s) => {
            setEditing(null);
            void list.refetch();
            if (open) setOpen(s);
          }}
        />
      )}
      {open && !editing && <SupplierDetail supplier={open} onClose={() => setOpen(null)} onEdit={() => setEditing(open)} onChanged={(s) => (setOpen(s), void list.refetch())} />}
    </div>
  );
}

function SupplierForm({ supplier, onClose, onSaved }: { supplier: Supplier | null; onClose: () => void; onSaved: (s: Supplier) => void }) {
  const { business, can } = useSession();
  const bid = business!.id;
  const [f, setF] = useState<SupplierInput>({
    name: supplier?.name ?? "",
    phone: supplier?.phone ?? "",
    email: supplier?.email ?? "",
    taxId: supplier?.taxId ?? "",
    region: supplier?.region ?? "",
    address: supplier?.address ?? "",
    notes: supplier?.notes ?? "",
    archived: supplier?.archived ?? false,
  });
  const set = (k: keyof SupplierInput, v: string | boolean) => setF((x) => ({ ...x, [k]: v }));
  const save = useMutation({
    mutationFn: () => (supplier ? api.updateSupplier(bid, supplier.id, f) : api.createSupplier(bid, f)),
    onSuccess: onSaved,
  });
  return (
    <Modal
      title={supplier ? `Edit ${supplier.name}` : "New supplier"}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!f.name.trim() || save.isPending} onClick={() => save.mutate()}>
            Save
          </button>
        </>
      }
    >
      <form className="form-grid" onSubmit={(e) => (e.preventDefault(), save.mutate())}>
        {(
          [
            ["name", "Name"],
            ["phone", "Phone"],
            ["email", "Email"],
            ["taxId", business?.taxIdLabel || "Tax ID"],
            ["region", "Region / state code"],
          ] as const
        ).map(([k, label]) => (
          <label key={k} className="field">
            <span>{label}</span>
            <input value={f[k]} onChange={(e) => set(k, e.target.value)} autoFocus={k === "name"} />
          </label>
        ))}
        <label className="field span2">
          <span>Address</span>
          <input value={f.address} onChange={(e) => set("address", e.target.value)} />
        </label>
        <label className="field span2">
          <span>Notes</span>
          <textarea rows={2} value={f.notes} onChange={(e) => set("notes", e.target.value)} />
        </label>
        {supplier && can.admin && (
          <label className="check span2">
            <input type="checkbox" checked={!!f.archived} onChange={(e) => set("archived", e.target.checked)} /> Archived
          </label>
        )}
        <button type="submit" hidden />
        <div className="span2">
          <ErrorBanner error={save.error} />
        </div>
      </form>
    </Modal>
  );
}

function SupplierDetail({ supplier, onClose, onEdit, onChanged }: { supplier: Supplier; onClose: () => void; onEdit: () => void; onChanged: (s: Supplier) => void }) {
  const { business, store, currency, can } = useSession();
  const bid = business!.id;
  const ledger = useQuery({ queryKey: ["supplierLedger", bid, supplier.id], queryFn: () => api.supplierLedger(bid, supplier.id, { limit: 200 }) });
  const [p, setP] = useState({ amount: "", method: "cash", refNo: "", note: "", from: "store" as "store" | "bank" });
  const pay = useMutation({
    mutationFn: () =>
      api.paySupplier(bid, supplier.id, {
        storeId: p.from === "store" ? store?.id : undefined,
        amount: parseMoney(p.amount, currency),
        method: p.method,
        refNo: p.refNo,
        note: p.note,
      }),
    onSuccess: (s) => {
      setP({ ...p, amount: "", refNo: "", note: "" });
      onChanged(s);
      void ledger.refetch();
    },
  });
  const m = (v: number) => money(v, currency);
  return (
    <Modal title={supplier.name} onClose={onClose} wide>
      <div className="row between">
        <div>
          We owe <strong>{m(supplier.balance)}</strong> {supplier.phone && <span className="muted">· {supplier.phone}</span>}
        </div>
        <button onClick={onEdit}>Edit</button>
      </div>
      <form className="row" onSubmit={(e) => (e.preventDefault(), pay.mutate())}>
        <strong>Pay</strong>
        <input placeholder="Amount" inputMode="decimal" value={p.amount} onChange={(e) => setP({ ...p, amount: e.target.value })} style={{ width: 120 }} />
        <select aria-label="Paid from" value={p.from} onChange={(e) => setP({ ...p, from: e.target.value as "store" | "bank" })}>
          {store && <option value="store">From {store.name}'s till</option>}
          {can.admin && <option value="bank">By the business (bank)</option>}
        </select>
        <select aria-label="Method" value={p.method} onChange={(e) => setP({ ...p, method: e.target.value })}>
          {PAY_METHODS.map((x) => (
            <option key={x} value={x}>
              {methodName(x)}
            </option>
          ))}
        </select>
        <input placeholder="Their bill / cheque no." value={p.refNo} onChange={(e) => setP({ ...p, refNo: e.target.value })} />
        <button className="primary" disabled={!(parseMoney(p.amount, currency) > 0) || pay.isPending}>
          Record payment
        </button>
      </form>
      {p.from === "store" && p.method === "cash" && <p className="muted small">Cash is taken out of your open shift.</p>}
      <ErrorBanner error={pay.error ?? ledger.error} />
      <table className="table compact">
        <thead>
          <tr>
            <th>Date</th>
            <th>What</th>
            <th>Ref</th>
            <th className="num">Amount</th>
            <th className="num">Balance</th>
          </tr>
        </thead>
        <tbody>
          {ledger.data?.map((e) => (
            <tr key={e.id}>
              <td className="small">{dateTime(e.createdAt)}</td>
              <td>
                {e.kind} {e.method && <span className="muted small">{methodName(e.method)}</span>}
              </td>
              <td className="small">{e.refNo || e.note}</td>
              <td className="num">{m(e.amount)}</td>
              <td className="num strong">{m(e.balance)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}
