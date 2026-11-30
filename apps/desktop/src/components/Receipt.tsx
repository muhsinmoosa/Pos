import { Fragment, useState } from "react";
import { errorMessage } from "../lib/api";
import { money, qty } from "../lib/format";
import { methodLabel, printReceipt, type ReceiptData } from "../lib/receipt";

/** On-screen receipt preview (the printed version is receiptHtml). */
export function ReceiptView({ r }: { r: ReceiptData }) {
  const m = (v: number) => money(v, r.currency);
  return (
    <div className="receipt">
      <div className="receipt-head">
        <strong>{r.storeName}</strong>
        {r.storeAddress && <div className="muted">{r.storeAddress}</div>}
        <div>
          {r.receiptNo} · {new Date(r.occurredAt).toLocaleString(undefined, { timeZone: r.timezone })}
        </div>
        {r.pending && <div className="badge warn">Offline sale — pending sync</div>}
      </div>
      <table className="receipt-lines">
        <tbody>
          {r.lines.map((l, i) => (
            <tr key={i}>
              <td>
                {l.name}
                <div className="muted small">
                  {qty(l.quantity, l.unit)} × {m(l.unitPrice)}
                  {l.discount ? ` − ${m(l.discount)}` : ""}
                </div>
              </td>
              <td className="num">{m(l.total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="totals">
        <dt>Subtotal</dt>
        <dd>{m(r.subtotal)}</dd>
        {r.discount > 0 && (
          <>
            <dt>Discount</dt>
            <dd>−{m(r.discount)}</dd>
          </>
        )}
        <dt>Tax{r.pricesIncludeTax ? " (incl.)" : ""}</dt>
        <dd>{m(r.tax)}</dd>
        <dt className="grand">Total</dt>
        <dd className="grand">{m(r.total)}</dd>
        {r.payments.map((p, i) => (
          <Fragment key={i}>
            <dt>{methodLabel[p.method]}</dt>
            <dd>{m(p.amount)}</dd>
          </Fragment>
        ))}
        {r.change > 0 && (
          <>
            <dt>Change</dt>
            <dd>{m(r.change)}</dd>
          </>
        )}
      </dl>
      {r.footer && <div className="receipt-foot">{r.footer}</div>}
    </div>
  );
}

export function PrintButton({ r, className }: { r: ReceiptData; className?: string }) {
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
            await printReceipt(r);
          } catch (e) {
            setErr(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Printing…" : "Print"}
      </button>
      {err && <span className="error-text">{err}</span>}
    </>
  );
}
