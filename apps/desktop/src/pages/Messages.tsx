import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ErrorBanner } from "../components/Notices";
import { api } from "../lib/api";
import { dateTime } from "../lib/format";
import { useSession } from "../lib/session";

/** Every bill and reminder sent by WhatsApp/SMS, and the ones that weren't (and why). */
export function MessagesPage() {
  const { business } = useSession();
  const bid = business!.id;
  const [status, setStatus] = useState("");
  const q = useQuery({ queryKey: ["messages", bid, status], queryFn: () => api.messages(bid, { status, limit: 200 }) });
  return (
    <div className="page">
      <div className="page-head">
        <h1>Messages</h1>
        <div className="spacer" />
        <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All</option>
          <option value="sent">Sent</option>
          <option value="failed">Failed</option>
          <option value="skipped">Not sent</option>
        </select>
      </div>
      <p className="muted small">Templates and the WhatsApp/SMS switch are in Settings → Messages.</p>
      <ErrorBanner error={q.error} />
      <table className="table">
        <thead>
          <tr>
            <th>When</th>
            <th>To</th>
            <th>What</th>
            <th>Message</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {q.data?.map((m) => (
            <tr key={m.id}>
              <td className="small">{dateTime(m.createdAt)}</td>
              <td className="mono small">{m.recipient}</td>
              <td>
                {m.template} <span className="muted small">{m.channel}</span>
              </td>
              <td className="small">{m.body}</td>
              <td>
                <span className={`badge ${m.status === "sent" ? "ok" : m.status === "failed" ? "danger" : ""}`}>{m.status}</span>
                {m.error && <div className="muted small">{m.error}</div>}
              </td>
            </tr>
          ))}
          {q.data?.length === 0 && (
            <tr>
              <td colSpan={5} className="empty">
                No messages yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
