import type { Voucher } from "@pos/api-client";
import { parseMoney } from "@pos/api-client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { CustomerPicker } from "../components/CustomerPicker";
import { Modal } from "../components/Modal";
import { ErrorBanner } from "../components/Notices";
import { QrCode } from "../components/QrCode";
import { api } from "../lib/api";
import { isApprovalCancelled, useApproval } from "../lib/approval";
import { dateTime, money } from "../lib/format";
import { printReceiptDoc } from "../lib/hardware/print";
import { escapeHtml } from "../lib/receipt";
import { useSession } from "../lib/session";
import { methodName, PAY_METHODS } from "./Customers";

/** Gift vouchers and store credit: sell or give one, check a balance, cancel. Spending is a payment method at the till. */
export function VouchersPage() {
  const { business, currency, can } = useSession();
  const bid = business!.id;
  const [q, setQ] = useState("");
  const [active, setActive] = useState(true);
  const [issuing, setIssuing] = useState(false);
  const [shown, setShown] = useState<Voucher | null>(null);
  const [check, setCheck] = useState("");
  const list = useQuery({ queryKey: ["vouchers", bid, q, active], queryFn: () => api.vouchers(bid, { q, active, limit: 100 }) });
  const lookup = useMutation({ mutationFn: () => api.voucher(bid, check), onSuccess: setShown });
  const voidM = useMutation({
    mutationFn: (v: Voucher) => api.voidVoucher(bid, v.code, prompt(`Why cancel ${v.code}?`) ?? ""),
    onSuccess: (v) => (setShown(v), void list.refetch()),
  });
  const m = (v: number) => money(v, currency);
  const state = (v: Voucher) => (v.voided ? "Cancelled" : v.expiresAt && Date.parse(v.expiresAt) < Date.now() ? "Expired" : v.balance === 0 ? "Used" : "Active");
  return (
    <div className="page">
      <div className="page-head">
        <h1>Vouchers</h1>
        <div className="spacer" />
        <form className="row" onSubmit={(e) => (e.preventDefault(), lookup.mutate())}>
          <input placeholder="Check a code" value={check} onChange={(e) => setCheck(e.target.value)} />
          <button disabled={!check.trim()}>Check</button>
        </form>
        <button className="primary" onClick={() => setIssuing(true)}>
          + Sell or give a voucher
        </button>
      </div>
      <ErrorBanner error={lookup.error ?? list.error ?? voidM.error} />
      <div className="filters">
        <input className="search" placeholder="Search code or customer" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Only usable ones
        </label>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Code</th>
            <th>Kind</th>
            <th>Customer</th>
            <th className="num">Value</th>
            <th className="num">Left</th>
            <th>Expires</th>
            <th>State</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((v) => (
            <tr key={v.id} className="clickable" onClick={() => setShown(v)}>
              <td className="mono strong">{v.code}</td>
              <td>{v.kind === "gift" ? (v.sold ? "Gift (sold)" : "Gift (free)") : "Store credit"}</td>
              <td>{v.customerName}</td>
              <td className="num">{m(v.initial)}</td>
              <td className="num strong">{m(v.balance)}</td>
              <td className="small">{v.expiresAt ? dateTime(v.expiresAt) : "Never"}</td>
              <td>{state(v)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {issuing && <IssueVoucher onClose={() => setIssuing(false)} onDone={(v) => (setIssuing(false), setShown(v), void list.refetch())} />}
      {shown && (
        <Modal
          title={`Voucher ${shown.code}`}
          onClose={() => setShown(null)}
          footer={
            <>
              {can.admin && !shown.voided && (
                <button className="danger" onClick={() => voidM.mutate(shown)}>
                  Cancel voucher
                </button>
              )}
              <button className="primary" onClick={() => void printVoucher(shown, business!.name, currency)}>
                Print
              </button>
            </>
          }
        >
          <div className="row">
            <QrCode text={shown.code} size={140} label={`Voucher ${shown.code}`} />
            <dl className="kv">
              <dt>Left</dt>
              <dd className="strong">{m(shown.balance)}</dd>
              <dt>Value</dt>
              <dd>{m(shown.initial)}</dd>
              <dt>State</dt>
              <dd>{state(shown)}</dd>
              <dt>Expires</dt>
              <dd>{shown.expiresAt ? dateTime(shown.expiresAt) : "Never"}</dd>
              {shown.customerName && (
                <>
                  <dt>Customer</dt>
                  <dd>{shown.customerName}</dd>
                </>
              )}
            </dl>
          </div>
        </Modal>
      )}
    </div>
  );
}

function IssueVoucher({ onClose, onDone }: { onClose: () => void; onDone: (v: Voucher) => void }) {
  const { business, store, currency } = useSession();
  const approve = useApproval();
  const [f, setF] = useState({ amount: "", sold: true, method: "cash", code: "", validDays: "365", note: "" });
  const [customer, setCustomer] = useState<{ id: string; name: string } | null>(null);
  const [picking, setPicking] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const amount = parseMoney(f.amount, currency);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const v = await approve(
        (pin) =>
          api.issueVoucher(business!.id, {
            storeId: store!.id,
            amount,
            sold: f.sold,
            method: f.method,
            code: f.code || undefined,
            validDays: Number(f.validDays) || 0,
            note: f.note,
            customerId: customer?.id,
            approvalPin: pin,
          }),
        `Giving away a ${money(amount, currency)} voucher`,
      );
      onDone(v);
    } catch (e) {
      if (!isApprovalCancelled(e)) setErr(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="New voucher"
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!(amount > 0) || busy} onClick={() => void submit()}>
            {f.sold ? `Take ${f.amount ? money(amount, currency) : "payment"}` : "Give voucher"}
          </button>
        </>
      }
    >
      <div className="seg">
        <button className={f.sold ? "active" : ""} onClick={() => setF({ ...f, sold: true })}>
          Sell
        </button>
        <button className={!f.sold ? "active" : ""} onClick={() => setF({ ...f, sold: false })}>
          Give away (manager)
        </button>
      </div>
      <div className="form-grid">
        <label className="field">
          <span>Value</span>
          <input autoFocus inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
        </label>
        {f.sold && (
          <label className="field">
            <span>Paid by</span>
            <select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>
              {PAY_METHODS.map((x) => (
                <option key={x} value={x}>
                  {methodName(x)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>Code on a printed card (optional)</span>
          <input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} />
        </label>
        <label className="field">
          <span>Valid for (days, 0 = no expiry)</span>
          <input inputMode="numeric" value={f.validDays} onChange={(e) => setF({ ...f, validDays: e.target.value })} />
        </label>
        <label className="field span2">
          <span>Note</span>
          <input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
        </label>
        <div className="span2 row">
          <span>For {customer ? <strong>{customer.name}</strong> : "anyone who holds it"}</span>
          <button type="button" onClick={() => setPicking(true)}>
            {customer ? "Change" : "Link a customer"}
          </button>
        </div>
      </div>
      <ErrorBanner error={err} />
      {picking && <CustomerPicker onClose={() => setPicking(false)} onPick={(c) => (setCustomer(c), setPicking(false))} />}
    </Modal>
  );
}

function printVoucher(v: Voucher, businessName: string, currency: string) {
  const value = money(v.balance, currency);
  return printReceiptDoc(
    {
      title: [v.kind === "gift" ? "Gift voucher" : "Store credit"],
      header: [businessName],
      meta: [
        ["Code", v.code],
        ["Valid until", v.expiresAt ? new Date(v.expiresAt).toLocaleDateString() : "No expiry"],
      ],
      lines: [{ name: "Value", amount: value, big: true }],
      footer: ["Show this code when you pay."],
      qr: v.code,
    },
    `<!doctype html><html><body style="font:14px monospace;width:72mm;text-align:center"><h2>${v.kind === "gift" ? "Gift voucher" : "Store credit"}</h2>
<p>${escapeHtml(businessName)}</p><h1>${escapeHtml(value)}</h1><p style="font-size:18px"><b>${escapeHtml(v.code)}</b></p>
<p>${v.expiresAt ? "Valid until " + escapeHtml(new Date(v.expiresAt).toLocaleDateString()) : "No expiry"}</p></body></html>`,
  );
}
