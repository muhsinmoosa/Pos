import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { Customer } from "@pos/api-client";
import { Modal } from "./Modal";
import { api, errorMessage } from "../lib/api";
import { money } from "../lib/format";
import { useSession } from "../lib/session";

/**
 * Pick or add the customer for a sale or an order. Shared by every module: customers belong to the business.
 * Shows what each customer owes and their credit limit, so the till can offer "on account" only when it fits.
 */
export function CustomerPicker({ onPick, onClose }: { onPick: (c: Customer) => void; onClose: () => void }) {
  const { business, currency } = useSession();
  const bid = business!.id;
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: "", phone: "", taxId: "" });
  const list = useQuery({
    queryKey: ["customers", bid, q],
    queryFn: () => api.customers(bid, { q, limit: 20 }),
  });
  const add = useMutation({
    mutationFn: () => api.createCustomer(bid, { name: f.name.trim(), phone: f.phone, taxId: f.taxId }),
    onSuccess: onPick,
  });
  return (
    <Modal
      title={adding ? "New customer" : "Customer"}
      onClose={onClose}
      footer={
        adding ? (
          <>
            <button onClick={() => setAdding(false)}>Back</button>
            <button className="primary" disabled={!f.name.trim() || add.isPending} onClick={() => add.mutate()}>
              Add customer
            </button>
          </>
        ) : (
          <button
            className="primary"
            onClick={() => {
              setF({ name: /^[+\d\s]+$/.test(q) ? "" : q, phone: /^[+\d\s]+$/.test(q) ? q : "", taxId: "" });
              setAdding(true);
            }}
          >
            + New customer
          </button>
        )
      }
    >
      {adding ? (
        <div className="form">
          <label>
            Name
            <input autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </label>
          <label>
            Phone
            <input value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} inputMode="tel" />
          </label>
          <label>
            {business?.taxIdLabel || "Tax ID"} <span className="muted small">(business customers: makes the invoice B2B)</span>
            <input value={f.taxId} onChange={(e) => setF({ ...f, taxId: e.target.value })} />
          </label>
          {add.error && <div className="banner error">{errorMessage(add.error)}</div>}
        </div>
      ) : (
        <>
          <input autoFocus placeholder="Search name, phone or tax ID" value={q} onChange={(e) => setQ(e.target.value)} />
          {list.error && <div className="banner error">{errorMessage(list.error)}</div>}
          <ul className="pick-list">
            {list.data?.items.map((c) => (
              <li key={c.id}>
                <button className="pick-row" onClick={() => onPick(c)}>
                  <span>
                    <strong>{c.name}</strong> <span className="muted small">{c.phone}</span>
                    {c.taxId && <span className="badge">{c.taxId}</span>}
                  </span>
                  <span className="small">
                    {c.balance > 0 && <span className="badge warn">owes {money(c.balance, currency)}</span>}
                    {c.creditLimit > 0 && <span className="muted"> credit {money(c.creditLimit, currency)}</span>}
                  </span>
                </button>
              </li>
            ))}
            {list.data && list.data.items.length === 0 && <li className="muted">No customers found.</li>}
          </ul>
        </>
      )}
    </Modal>
  );
}

/** Credit left on a customer's account (0 when they have no credit account). */
export const creditLeft = (c: Pick<Customer, "creditLimit" | "balance">) => Math.max(0, c.creditLimit - c.balance);
