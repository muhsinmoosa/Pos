import type { Campaign, CampaignInput, CampaignSegment } from "@pos/api-client";
import { parseMoney } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Modal } from "../components/Modal";
import { ErrorBanner } from "../components/Notices";
import { api, uuid } from "../lib/api";
import { dateTime, money } from "../lib/format";
import { useSession } from "../lib/session";

/** Offers by WhatsApp/SMS to customers who agreed to them: pick who, write the text, preview, send. The server sends
 * them a few at a time in the background; each message is in the Messages log too. */
export function OffersPage() {
  const { business } = useSession();
  const bid = business!.id;
  const [creating, setCreating] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ["campaigns", bid],
    queryFn: () => api.campaigns(bid, { limit: 100 }),
    // Keep the counts moving while something is being sent.
    refetchInterval: (q) => (q.state.data?.some((c) => c.status === "sending") ? 5000 : false),
  });
  return (
    <div className="page">
      <div className="page-head">
        <h1>Offers</h1>
        <div className="spacer" />
        <button className="primary" onClick={() => setCreating(true)}>
          + New offer
        </button>
      </div>
      <p className="muted small">
        Sent only to customers who agreed to offers (tick it on the customer). WhatsApp needs an approved template; the switch is in
        Settings → Messages.
      </p>
      <ErrorBanner error={list.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Sent</th>
            <th>Name</th>
            <th className="num">To</th>
            <th className="num">Sent</th>
            <th className="num">Not sent</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((c) => (
            <tr key={c.id} className="clickable" onClick={() => setShown(c.id)}>
              <td className="small">{dateTime(c.createdAt)}</td>
              <td className="strong">{c.name}</td>
              <td className="num">{c.recipients}</td>
              <td className="num">{c.sent}</td>
              <td className="num">{c.failed + c.skipped}</td>
              <td>
                <StatusBadge c={c} />
              </td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No offers sent yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {creating && <NewOffer onClose={() => setCreating(false)} onDone={(c) => (setCreating(false), setShown(c.id), void list.refetch())} />}
      {shown && <OfferDetail id={shown} onClose={() => setShown(null)} />}
    </div>
  );
}

function StatusBadge({ c }: { c: Campaign }) {
  const cls = c.status === "done" ? "ok" : c.status === "cancelled" ? "danger" : "warn";
  const text = c.status === "sending" ? `Sending ${c.sent + c.failed + c.skipped}/${c.recipients}` : c.status === "done" ? "Done" : "Cancelled";
  return <span className={`badge ${cls}`}>{text}</span>;
}

const DEFAULT_BODY = "Hi {{name}}, here is {{amount}} off on your next visit to {{business}}. Use code {{voucher}}.";

function NewOffer({ onClose, onDone }: { onClose: () => void; onDone: (c: Campaign) => void }) {
  const { business, currency } = useSession();
  const bid = business!.id;
  const clientId = useMemo(() => uuid(), []);
  const [f, setF] = useState({
    name: "",
    body: DEFAULT_BODY,
    providerTemplate: "",
    voucher: "",
    voucherDays: "30",
    inactiveDays: "",
    minSpend: "",
    minVisits: "",
    sinceDays: "365",
    birthdayMonth: false,
    hasPoints: false,
    excludeDues: true,
  });
  const set = (k: keyof typeof f, v: string | boolean) => setF((x) => ({ ...x, [k]: v }));
  const int = (s: string) => (s.trim() ? Math.max(0, Math.floor(Number(s)) || 0) : 0);
  const segment: CampaignSegment = {
    inactiveDays: int(f.inactiveDays),
    minSpend: f.minSpend.trim() ? parseMoney(f.minSpend, currency) || 0 : 0,
    minVisits: int(f.minVisits),
    sinceDays: int(f.sinceDays),
    birthdayMonth: f.birthdayMonth,
    minPoints: f.hasPoints ? 1 : 0,
    excludeDues: f.excludeDues,
  };
  const voucherAmount = f.voucher.trim() ? parseMoney(f.voucher, currency) || 0 : 0;
  const input: Omit<CampaignInput, "clientId" | "name"> = {
    body: f.body,
    providerTemplate: f.providerTemplate,
    segment,
    voucherAmount,
    voucherDays: int(f.voucherDays),
  };
  const key = JSON.stringify(input);
  // Preview as the filters change (debounced).
  const [previewKey, setPreviewKey] = useState(key);
  useEffect(() => {
    const t = setTimeout(() => setPreviewKey(key), 400);
    return () => clearTimeout(t);
  }, [key]);
  const preview = useQuery({
    queryKey: ["campaign-preview", bid, previewKey],
    queryFn: () => api.previewCampaign(bid, JSON.parse(previewKey) as Omit<CampaignInput, "clientId" | "name">),
  });
  const send = useMutation({ mutationFn: () => api.createCampaign(bid, { ...input, clientId, name: f.name.trim() }), onSuccess: onDone });
  const p = preview.data;
  const canSend = !!f.name.trim() && !!f.body.trim() && !!p && p.count > 0 && p.messagingOn && !send.isPending;
  return (
    <Modal
      title="New offer"
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button
            className="primary"
            disabled={!canSend}
            onClick={() => {
              if (confirm(`Send "${f.name.trim()}" to ${p?.count} customers?`)) send.mutate();
            }}
          >
            Send to {p?.count ?? "…"} customers
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label className="field span2">
          <span>Name (for you)</span>
          <input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Diwali offer" autoFocus />
        </label>
        <label className="field span2">
          <span>Message — {"{{name}} {{points}} {{voucher}} {{amount}} {{business}}"}</span>
          <textarea rows={3} value={f.body} onChange={(e) => set("body", e.target.value)} />
        </label>
        <label className="field">
          <span>Voucher for each ({currency}, empty = none)</span>
          <input value={f.voucher} onChange={(e) => set("voucher", e.target.value)} inputMode="decimal" />
        </label>
        <label className="field">
          <span>Voucher valid for days (0 = no expiry)</span>
          <input value={f.voucherDays} onChange={(e) => set("voucherDays", e.target.value)} inputMode="numeric" disabled={!voucherAmount} />
        </label>
        <label className="field span2">
          <span>Approved WhatsApp template (if your channel needs one)</span>
          <input value={f.providerTemplate} onChange={(e) => set("providerTemplate", e.target.value)} />
        </label>
        <h3 className="span2">Who gets it</h3>
        <label className="field">
          <span>Not visited for days</span>
          <input value={f.inactiveDays} onChange={(e) => set("inactiveDays", e.target.value)} inputMode="numeric" placeholder="any" />
        </label>
        <label className="field">
          <span>Spent at least ({currency})</span>
          <input value={f.minSpend} onChange={(e) => set("minSpend", e.target.value)} inputMode="decimal" placeholder="any" />
        </label>
        <label className="field">
          <span>Visits at least</span>
          <input value={f.minVisits} onChange={(e) => set("minVisits", e.target.value)} inputMode="numeric" placeholder="any" />
        </label>
        <label className="field">
          <span>…in the last days</span>
          <input value={f.sinceDays} onChange={(e) => set("sinceDays", e.target.value)} inputMode="numeric" />
        </label>
        <label className="check">
          <input type="checkbox" checked={f.birthdayMonth} onChange={(e) => set("birthdayMonth", e.target.checked)} /> Birthday this month
        </label>
        <label className="check">
          <input type="checkbox" checked={f.hasPoints} onChange={(e) => set("hasPoints", e.target.checked)} /> Has loyalty points
        </label>
        <label className="check span2">
          <input type="checkbox" checked={f.excludeDues} onChange={(e) => set("excludeDues", e.target.checked)} /> Leave out customers who owe
          money
        </label>
        <div className="span2">
          <h3>
            Preview: {p ? `${p.count} customer${p.count === 1 ? "" : "s"}` : "…"} {p && `by ${p.channel}`}
          </h3>
          {p && !p.messagingOn && <p className="warn-text small">Messages are off: turn on WhatsApp or SMS in Settings → Messages first.</p>}
          {p?.samples.map((s) => (
            <div key={s.customerId} className="card small">
              <div className="card-label">{s.name}</div>
              <div>{s.body}</div>
            </div>
          ))}
          {voucherAmount > 0 && p && p.count > 0 && (
            <p className="muted small">
              Gives away {money(voucherAmount * p.count, currency)} in vouchers at most (only to messages that go out). Logged in the audit log.
            </p>
          )}
          <ErrorBanner error={preview.error ?? send.error} />
        </div>
      </div>
    </Modal>
  );
}

function OfferDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const { business } = useSession();
  const bid = business!.id;
  const qc = useQueryClient();
  const d = useQuery({
    queryKey: ["campaign", bid, id],
    queryFn: () => api.campaign(bid, id),
    refetchInterval: (q) => (q.state.data?.status === "sending" ? 3000 : false),
  });
  const cancel = useMutation({
    mutationFn: () => api.cancelCampaign(bid, id),
    onSuccess: () => {
      void d.refetch();
      void qc.invalidateQueries({ queryKey: ["campaigns", bid] });
    },
  });
  const c = d.data;
  return (
    <Modal
      title={c?.name ?? "Offer"}
      onClose={onClose}
      footer={
        <>
          {c?.status === "sending" && (
            <button className="danger" disabled={cancel.isPending} onClick={() => confirm("Stop sending this offer?") && cancel.mutate()}>
              Stop sending
            </button>
          )}
          <button onClick={onClose}>Close</button>
        </>
      }
    >
      <ErrorBanner error={d.error ?? cancel.error} />
      {c && (
        <>
          <p>
            <StatusBadge c={c} /> {c.sent} sent, {c.failed} failed, {c.skipped} not sent of {c.recipients}
          </p>
          <p className="small">{c.body}</p>
          <table className="table">
            <thead>
              <tr>
                <th>Customer</th>
                <th>Status</th>
                <th>Voucher</th>
              </tr>
            </thead>
            <tbody>
              {c.recipientList.map((r) => (
                <tr key={r.customerId}>
                  <td>{r.name}</td>
                  <td>
                    {r.status}
                    {r.error && <div className="muted small">{r.error}</div>}
                  </td>
                  <td className="mono small">{r.voucherCode}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Modal>
  );
}
