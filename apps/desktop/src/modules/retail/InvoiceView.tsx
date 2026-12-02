import type { MessageRecord, Sale } from "@pos/api-client";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { api, errorMessage } from "../../lib/api";

/** On-screen preview of a printed document (invoice, credit note): the same HTML the printer gets. */
export function DocPreview({ html, title, height = 460 }: { html: string; title: string; height?: number }) {
  return (
    <iframe
      title={title}
      srcDoc={html}
      sandbox=""
      style={{ width: "100%", height, border: "1px solid var(--border)", borderRadius: 8, background: "#fff" }}
    />
  );
}

/** Prints a document on the receipt printer (printInvoice / printCreditNote), showing any printer error next to the button. */
export function PrintDocButton({ print, label = "Print", className }: { print: () => Promise<void>; label?: string; className?: string }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <button
        className={className}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await print();
          } catch (e) {
            setErr(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Printing…" : label}
      </button>
      {err && <span className="error-text">{err}</span>}
    </>
  );
}

/** "Send bill": WhatsApp / SMS to the sale's customer, or to a phone number the customer gives (walk-ins). */
export function SendBillButton({ sid, sale, className }: { sid: string; sale: Sale; className?: string }) {
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState(sale.customerId ? "" : sale.customerPhone);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<MessageRecord | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const send = async () => {
    setBusy(true);
    setErr(null);
    try {
      setResult(
        await api.sendReceipt(sid, {
          customerId: sale.customerId && !phone.trim() ? sale.customerId : undefined,
          phone: phone.trim() || undefined,
          refModule: "retail",
          refId: sale.id,
          refNo: sale.receiptNo,
          total: sale.total,
          requested: true,
        }),
      );
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const canSend = !!phone.trim() || !!sale.customerId;
  return (
    <>
      <button className={className} onClick={() => (setOpen(true), setResult(null), setErr(null))}>
        Send bill
      </button>
      {open && (
        <Modal
          title={`Send bill ${sale.receiptNo}`}
          onClose={() => setOpen(false)}
          footer={
            <>
              <button onClick={() => setOpen(false)}>{result?.status === "sent" ? "Close" : "Cancel"}</button>
              {result?.status !== "sent" && (
                <button className="primary" disabled={busy || !canSend} onClick={() => void send()}>
                  {busy ? "Sending…" : "Send"}
                </button>
              )}
            </>
          }
        >
          {sale.customerId && (
            <p>
              Sends to {sale.customerName || "the customer"}
              {sale.customerPhone ? ` (${sale.customerPhone})` : ""}, or type another number.
            </p>
          )}
          <label className="field">
            <span>{sale.customerId ? "Other phone (optional)" : "Customer's phone"}</span>
            <input
              inputMode="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && canSend && !busy && void send()}
              placeholder="With country code, e.g. +91…"
              autoFocus
            />
          </label>
          {result && (
            <div className={`banner${result.status === "sent" ? "" : " error"}`}>
              {result.status === "sent"
                ? `Sent to ${result.recipient}.`
                : result.status === "skipped"
                  ? `Not sent: ${result.error || "messages are off for this business"}.`
                  : `Sending failed: ${result.error}`}
            </div>
          )}
          {err && <div className="banner error">{err}</div>}
        </Modal>
      )}
    </>
  );
}
