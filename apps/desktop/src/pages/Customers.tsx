import type { Customer, CustomerInput, LedgerEntry } from "@pos/api-client";
import { parseMoney, toMoneyInput } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../components/Modal";
import { ErrorBanner } from "../components/Notices";
import { Pager } from "../components/Pager";
import { api } from "../lib/api";
import { dateTime, money } from "../lib/format";
import { escapeHtml, printHtml } from "../lib/receipt";
import { useSession } from "../lib/session";

const PAGE = 50;
export const PAY_METHODS = ["cash", "card", "upi", "bank", "cheque", "other"] as const;
export const methodName = (m: string) => ({ cash: "Cash", card: "Card", upi: "UPI", bank: "Bank", cheque: "Cheque", other: "Other", account: "On account", points: "Points", voucher: "Voucher" })[m] ?? m;

/** Customers of the business: search, who owes, add/edit, statement, collect dues, points. */
export function CustomersPage() {
  const { business, currency } = useSession();
  const bid = business!.id;
  const [q, setQ] = useState("");
  const [due, setDue] = useState(false);
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState<Customer | "new" | null>(null);
  const [open, setOpen] = useState<Customer | null>(null);
  const list = useQuery({ queryKey: ["customers", bid, q, due, offset], queryFn: () => api.customers(bid, { q, due, limit: PAGE, offset }) });
  const m = (v: number) => money(v, currency);

  return (
    <div className="page">
      <div className="page-head">
        <h1>Customers</h1>
        <div className="spacer" />
        <button className="primary" onClick={() => setEditing("new")}>
          + New customer
        </button>
      </div>
      <div className="filters">
        <input className="search" placeholder="Search name, phone, email or tax ID" value={q} onChange={(e) => (setQ(e.target.value), setOffset(0))} />
        <label className="check">
          <input type="checkbox" checked={due} onChange={(e) => (setDue(e.target.checked), setOffset(0))} /> Only those who owe
        </label>
      </div>
      <ErrorBanner error={list.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Phone</th>
            <th>{business?.taxIdLabel || "Tax ID"}</th>
            <th className="num">Owes</th>
            <th className="num">Credit limit</th>
            <th className="num">Points</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.items.map((c) => (
            <tr key={c.id} className="clickable" onClick={() => setOpen(c)}>
              <td className="strong">
                {c.name} {c.messageOptIn && <span className="badge" title="Agreed to bills by message">✉</span>}
                {c.marketingOptIn && <span className="badge" title="Agreed to offers">🎁</span>}
              </td>
              <td>{c.phone}</td>
              <td className="mono">{c.taxId}</td>
              <td className={`num ${c.balance > 0 ? "strong" : "muted"}`}>{c.balance ? m(c.balance) : "—"}</td>
              <td className="num muted">{c.creditLimit ? m(c.creditLimit) : "—"}</td>
              <td className="num">{c.points || "—"}</td>
            </tr>
          ))}
          {list.data?.items.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No customers found.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {list.data && <Pager offset={offset} limit={PAGE} total={list.data.total} onChange={setOffset} />}
      {editing && (
        <CustomerForm
          customer={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(c) => {
            setEditing(null);
            void list.refetch();
            if (open) setOpen(c);
          }}
        />
      )}
      {open && !editing && <CustomerDetail customer={open} onClose={() => setOpen(null)} onEdit={() => setEditing(open)} onChanged={(c) => (setOpen(c), void list.refetch())} />}
    </div>
  );
}

export function CustomerForm({ customer, onClose, onSaved }: { customer: Customer | null; onClose: () => void; onSaved: (c: Customer) => void }) {
  const { business, currency, can } = useSession();
  const bid = business!.id;
  const [f, setF] = useState({
    name: customer?.name ?? "",
    phone: customer?.phone ?? "",
    email: customer?.email ?? "",
    taxId: customer?.taxId ?? "",
    region: customer?.region ?? "",
    address: customer?.address ?? "",
    notes: customer?.notes ?? "",
    creditLimit: customer ? toMoneyInput(customer.creditLimit, currency) : "0",
    messageOptIn: customer?.messageOptIn ?? false,
    marketingOptIn: customer?.marketingOptIn ?? false,
    birthday: customer?.birthday ?? "",
    archived: customer?.archived ?? false,
  });
  const set = (k: keyof typeof f, v: string | boolean) => setF((x) => ({ ...x, [k]: v }));
  const owner = can.admin;
  const save = useMutation({
    mutationFn: () => {
      const body: CustomerInput = { ...f, name: f.name.trim(), creditLimit: parseMoney(f.creditLimit || "0", currency) || 0 };
      return customer ? api.updateCustomer(bid, customer.id, body) : api.createCustomer(bid, body);
    },
    onSuccess: onSaved,
  });
  return (
    <Modal
      title={customer ? `Edit ${customer.name}` : "New customer"}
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
        <label className="field">
          <span>Name</span>
          <input value={f.name} onChange={(e) => set("name", e.target.value)} autoFocus required />
        </label>
        <label className="field">
          <span>Phone</span>
          <input value={f.phone} onChange={(e) => set("phone", e.target.value)} inputMode="tel" />
        </label>
        <label className="field">
          <span>Email</span>
          <input type="email" value={f.email} onChange={(e) => set("email", e.target.value)} />
        </label>
        <label className="field">
          <span>{business?.taxIdLabel || "Tax ID"} (business customers)</span>
          <input value={f.taxId} onChange={(e) => set("taxId", e.target.value)} />
        </label>
        <label className="field">
          <span>Region / state code</span>
          <input value={f.region} onChange={(e) => set("region", e.target.value)} placeholder="Place of supply, e.g. 32" />
        </label>
        <label className="field">
          <span>Credit limit {owner ? "" : "(owners and admins)"}</span>
          <input value={f.creditLimit} onChange={(e) => set("creditLimit", e.target.value)} disabled={!owner} inputMode="decimal" />
        </label>
        <label className="field span2">
          <span>Address</span>
          <input value={f.address} onChange={(e) => set("address", e.target.value)} />
        </label>
        <label className="field span2">
          <span>Notes</span>
          <textarea rows={2} value={f.notes} onChange={(e) => set("notes", e.target.value)} />
        </label>
        <label className="field">
          <span>Birthday (for birthday offers)</span>
          <input type="date" value={f.birthday} onChange={(e) => set("birthday", e.target.value)} />
        </label>
        <div />
        <label className="check span2">
          <input type="checkbox" checked={f.messageOptIn} onChange={(e) => set("messageOptIn", e.target.checked)} /> Agrees to get bills and
          reminders by WhatsApp/SMS
        </label>
        <label className="check span2">
          <input type="checkbox" checked={f.marketingOptIn} onChange={(e) => set("marketingOptIn", e.target.checked)} /> Agrees to get offers by
          WhatsApp/SMS (untick when they ask to stop)
        </label>
        {customer && owner && (
          <label className="check span2">
            <input type="checkbox" checked={f.archived} onChange={(e) => set("archived", e.target.checked)} /> Archived (hidden from lists)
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

const kindName: Record<LedgerEntry["kind"], string> = { charge: "Sale on account", payment: "Payment", refund: "Refund", adjustment: "Adjustment" };

function CustomerDetail({ customer, onClose, onEdit, onChanged }: { customer: Customer; onClose: () => void; onEdit: () => void; onChanged: (c: Customer) => void }) {
  const { business, store, currency, can } = useSession();
  const bid = business!.id;
  const qc = useQueryClient();
  const c = useQuery({ queryKey: ["customer", bid, customer.id], queryFn: () => api.customer(bid, customer.id), initialData: customer });
  const ledger = useQuery({ queryKey: ["ledger", bid, customer.id], queryFn: () => api.customerLedger(bid, customer.id, { limit: 200 }) });
  const points = useQuery({ queryKey: ["points", bid, customer.id], queryFn: () => api.customerPoints(bid, customer.id, { limit: 50 }) });
  const [tab, setTab] = useState<"statement" | "points">("statement");
  const [pay, setPay] = useState({ amount: "", method: "cash", note: "" });
  const [adj, setAdj] = useState({ amount: "", note: "" });
  const [msg, setMsg] = useState("");
  const m = (v: number) => money(v, currency);
  const refresh = (cu: Customer) => {
    onChanged(cu);
    void qc.invalidateQueries({ queryKey: ["customer", bid, customer.id] });
    void qc.invalidateQueries({ queryKey: ["ledger", bid, customer.id] });
  };
  const collect = useMutation({
    mutationFn: () => api.payDues(bid, customer.id, { storeId: store!.id, amount: parseMoney(pay.amount, currency), method: pay.method, note: pay.note }),
    onSuccess: (cu) => (setPay({ amount: "", method: "cash", note: "" }), refresh(cu), void qc.invalidateQueries({ queryKey: ["shift"] })),
  });
  const adjust = useMutation({
    mutationFn: () => api.adjustCustomerBalance(bid, customer.id, parseMoney(adj.amount, currency), adj.note),
    onSuccess: (cu) => (setAdj({ amount: "", note: "" }), refresh(cu)),
  });
  const remind = useMutation({
    mutationFn: () => api.sendDuesReminder(bid, customer.id),
    onSuccess: (r) => setMsg(r.status === "sent" ? `Reminder sent to ${r.recipient}` : `Not sent: ${r.error}`),
  });
  const cu = c.data;

  const printStatement = () => {
    const rows = (ledger.data ?? [])
      .slice()
      .reverse()
      .map(
        (e) =>
          `<tr><td>${escapeHtml(dateTime(e.createdAt))}</td><td>${escapeHtml(kindName[e.kind])} ${escapeHtml(e.refNo || e.note)}</td><td class="r">${e.amount > 0 ? escapeHtml(m(e.amount)) : ""}</td><td class="r">${e.amount < 0 ? escapeHtml(m(-e.amount)) : ""}</td><td class="r">${escapeHtml(m(e.balance))}</td></tr>`,
      )
      .join("");
    void printHtml(
      `<!doctype html><html><head><meta charset="utf-8"><title>Statement ${escapeHtml(cu.name)}</title><style>
body{font:13px/1.4 system-ui,sans-serif;margin:16mm}h1{font-size:18px;margin:0}table{width:100%;border-collapse:collapse;margin-top:12px}
td,th{border-bottom:1px solid #ddd;padding:4px 6px;text-align:left}.r{text-align:right}.muted{color:#555}</style></head><body>
<h1>${escapeHtml(business!.legalName || business!.name)}</h1><div class="muted">${escapeHtml(business!.address)} ${business!.taxId ? escapeHtml(`${business!.taxIdLabel}: ${business!.taxId}`) : ""}</div>
<h2>Statement of account</h2><div><strong>${escapeHtml(cu.name)}</strong> ${escapeHtml(cu.phone)}<br>${escapeHtml(cu.address)}</div>
<table><thead><tr><th>Date</th><th>Details</th><th class="r">Debit</th><th class="r">Credit</th><th class="r">Balance</th></tr></thead><tbody>${rows}</tbody></table>
<p><strong>Balance due: ${escapeHtml(m(cu.balance))}</strong></p><p class="muted">Printed ${escapeHtml(dateTime(new Date().toISOString()))}</p></body></html>`,
      { silent: false },
    );
  };

  return (
    <Modal title={cu.name} onClose={onClose} wide>
      <div className="row between">
        <dl className="kv">
          <dt>Phone</dt>
          <dd>{cu.phone || "—"}</dd>
          <dt>Owes</dt>
          <dd className="strong">{m(cu.balance)}</dd>
          <dt>Credit limit</dt>
          <dd>{cu.creditLimit ? m(cu.creditLimit) : "No credit"}</dd>
          <dt>Points</dt>
          <dd>{cu.points}</dd>
          {cu.taxId && (
            <>
              <dt>{business?.taxIdLabel || "Tax ID"}</dt>
              <dd className="mono">{cu.taxId}</dd>
            </>
          )}
        </dl>
        <div className="actions">
          <button onClick={onEdit}>Edit</button>
          <button onClick={printStatement} disabled={!ledger.data}>
            Print statement
          </button>
          {can.admin && cu.balance > 0 && (
            <button onClick={() => remind.mutate()} disabled={remind.isPending}>
              Send reminder
            </button>
          )}
        </div>
      </div>
      {msg && <div className="banner">{msg}</div>}
      <ErrorBanner error={remind.error} />
      {store && (
        <form className="row" onSubmit={(e) => (e.preventDefault(), collect.mutate())}>
          <strong>Collect dues</strong>
          <input placeholder="Amount" inputMode="decimal" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} style={{ width: 120 }} />
          <select value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })} aria-label="Method">
            {PAY_METHODS.map((x) => (
              <option key={x} value={x}>
                {methodName(x)}
              </option>
            ))}
          </select>
          <input placeholder="Note" value={pay.note} onChange={(e) => setPay({ ...pay, note: e.target.value })} />
          <button className="primary" disabled={!(parseMoney(pay.amount, currency) > 0) || collect.isPending}>
            Record at {store.name}
          </button>
        </form>
      )}
      <ErrorBanner error={collect.error} />
      {can.admin && (
        <form className="row" onSubmit={(e) => (e.preventDefault(), adjust.mutate())}>
          <strong>Adjust balance</strong>
          <input placeholder="+ owes more / − less" value={adj.amount} onChange={(e) => setAdj({ ...adj, amount: e.target.value })} style={{ width: 160 }} />
          <input placeholder="Why (opening balance, write-off…)" value={adj.note} onChange={(e) => setAdj({ ...adj, note: e.target.value })} />
          <button disabled={!parseMoney(adj.amount, currency) || !adj.note.trim() || adjust.isPending}>Adjust</button>
        </form>
      )}
      <ErrorBanner error={adjust.error} />
      <nav className="seg">
        <button className={tab === "statement" ? "active" : ""} onClick={() => setTab("statement")}>
          Statement
        </button>
        <button className={tab === "points" ? "active" : ""} onClick={() => setTab("points")}>
          Points
        </button>
      </nav>
      {tab === "statement" ? (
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
                  {kindName[e.kind]} {e.method && <span className="muted small">{methodName(e.method)}</span>}
                </td>
                <td className="small">{e.refNo || e.note}</td>
                <td className="num">{m(e.amount)}</td>
                <td className="num strong">{m(e.balance)}</td>
              </tr>
            ))}
            {ledger.data?.length === 0 && (
              <tr>
                <td colSpan={5} className="empty">
                  No entries yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      ) : (
        <PointsTab bid={bid} cid={customer.id} data={points.data} reload={() => void points.refetch()} />
      )}
    </Modal>
  );
}

function PointsTab({ bid, cid, data, reload }: { bid: string; cid: string; data?: Awaited<ReturnType<typeof api.customerPoints>>; reload: () => void }) {
  const { can } = useSession();
  const [f, setF] = useState({ points: "", note: "" });
  const adj = useMutation({ mutationFn: () => api.adjustPoints(bid, cid, Number(f.points), f.note), onSuccess: () => (setF({ points: "", note: "" }), reload()) });
  return (
    <>
      <p>
        <strong>{data?.points ?? 0}</strong> points
      </p>
      {can.admin && (
        <form className="row" onSubmit={(e) => (e.preventDefault(), adj.mutate())}>
          <input placeholder="+/− points" value={f.points} onChange={(e) => setF({ ...f, points: e.target.value })} style={{ width: 110 }} />
          <input placeholder="Why" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
          <button disabled={!Number.isInteger(Number(f.points)) || !Number(f.points) || !f.note.trim() || adj.isPending}>Adjust points</button>
        </form>
      )}
      <ErrorBanner error={adj.error} />
      <table className="table compact">
        <tbody>
          {data?.entries.map((e) => (
            <tr key={e.id}>
              <td className="small">{dateTime(e.createdAt)}</td>
              <td>{e.kind}</td>
              <td className="small">{e.refNo || e.note}</td>
              <td className="num">{e.points > 0 ? `+${e.points}` : e.points}</td>
              <td className="num strong">{e.balance}</td>
              <td className="small muted">{e.expiresAt ? `expires ${dateTime(e.expiresAt)}` : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
