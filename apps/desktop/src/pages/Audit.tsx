import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ErrorBanner } from "../components/Notices";
import { api } from "../lib/api";
import { dateTime, money } from "../lib/format";
import { useSession } from "../lib/session";

const PAGE = 100;
const ACTIONS = ["", "retail.", "restaurant.", "shift.", "customer.", "supplier.", "voucher.", "payment.", "einvoice."];

/** Sensitive actions (voids, refunds, cash out, balance changes…): who, approved by whom, when. */
export function AuditPage() {
  const { business, stores, currency } = useSession();
  const bid = business!.id;
  const [f, setF] = useState({ storeId: "", action: "", from: "", to: "" });
  const [offset, setOffset] = useState(0);
  const q = useQuery({
    queryKey: ["audit", bid, f, offset],
    queryFn: () => api.auditLog(bid, { ...f, from: f.from || undefined, to: f.to || f.from || undefined, limit: PAGE, offset }),
  });
  const set = (k: keyof typeof f, v: string) => (setF({ ...f, [k]: v }), setOffset(0));
  const storeName = (id: string | null) => stores.find((s) => s.id === id)?.name ?? "";
  return (
    <div className="page">
      <div className="page-head">
        <h1>Audit log</h1>
      </div>
      <div className="filters">
        <select aria-label="Location" value={f.storeId} onChange={(e) => set("storeId", e.target.value)}>
          <option value="">All locations</option>
          {stores
            .filter((s) => s.businessId === bid)
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
        </select>
        <select aria-label="Action" value={f.action} onChange={(e) => set("action", e.target.value)}>
          {ACTIONS.map((a) => (
            <option key={a} value={a}>
              {a ? a.replace(".", "") : "All actions"}
            </option>
          ))}
        </select>
        <input type="date" aria-label="From" value={f.from} onChange={(e) => set("from", e.target.value)} />
        <input type="date" aria-label="To" value={f.to} onChange={(e) => set("to", e.target.value)} />
      </div>
      <ErrorBanner error={q.error} />
      <table className="table">
        <thead>
          <tr>
            <th>When</th>
            <th>Action</th>
            <th>Location</th>
            <th>By</th>
            <th>Approved by</th>
            <th className="num">Amount</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>
          {q.data?.map((a) => (
            <tr key={a.id}>
              <td className="small">{dateTime(a.createdAt)}</td>
              <td className="mono small">{a.action}</td>
              <td>{storeName(a.storeId)}</td>
              <td>{a.userName}</td>
              <td>{a.approverName}</td>
              <td className="num">{a.amount ? money(a.amount, currency) : ""}</td>
              <td className="small">{a.detail}</td>
            </tr>
          ))}
          {q.data?.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                Nothing recorded.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="pager">
        <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
          ‹ Newer
        </button>
        <button disabled={(q.data?.length ?? 0) < PAGE} onClick={() => setOffset(offset + PAGE)}>
          Older ›
        </button>
      </div>
    </div>
  );
}
