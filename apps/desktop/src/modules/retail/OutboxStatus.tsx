import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { dateTime } from "../../lib/format";
import { useSession } from "../../lib/session";
import { printInvoice } from "./invoice";
import { PrintDocButton } from "./InvoiceView";
import { outbox, startOutboxSync, useOutbox } from "./outbox";

/** Top-bar badge "N sales pending sync" and the review dialog; also starts the background outbox retry loop. */
export function OutboxStatus() {
  const qc = useQueryClient();
  const pending = useOutbox();
  const { store, business } = useSession();
  const [show, setShow] = useState(false);

  useEffect(() => {
    startOutboxSync(() => void qc.invalidateQueries({ queryKey: ["sales"] }));
  }, [qc]);

  if (!pending.length) return null;
  const failed = pending.filter((p) => p.failed).length;
  const waiting = pending.length - failed;
  return (
    <>
      <button className={`badge ${failed ? "danger" : "warn"} clickable`} onClick={() => setShow(true)}>
        {waiting > 0 && `${waiting} sale${waiting === 1 ? "" : "s"} pending sync`}
        {failed > 0 && ` ${failed} failed`}
      </button>
      {show && (
        <Modal title="Sales waiting to sync" onClose={() => setShow(false)} wide>
          <p className="muted">
            These sales were taken while the server was unreachable. They are retried automatically. Sales the server
            rejected are marked failed — review and discard them once handled.
          </p>
          <table className="table">
            <thead>
              <tr>
                <th>Queued</th>
                <th>Lines</th>
                <th>Attempts</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {pending.map((p) => (
                <tr key={p.sale.id}>
                  <td>{dateTime(p.queuedAt)}</td>
                  <td>{p.sale.lines.length}</td>
                  <td>{p.attempts}</td>
                  <td>{p.failed ? <span className="error-text">Failed: {p.lastError}</span> : p.lastError ?? "Pending"}</td>
                  <td>
                    {p.preview && (
                      <PrintDocButton
                        className="small"
                        label="Receipt"
                        print={() =>
                          printInvoice(p.preview!, {
                            pending: true,
                            timezone: store?.timezone,
                            storePhone: store?.phone,
                            footer: business?.receiptFooter,
                          })
                        }
                      />
                    )}{" "}
                    {p.failed && (
                      <button className="danger small" onClick={() => confirm("Discard this sale?") && outbox.discard(p.sale.id)}>
                        Discard
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Modal>
      )}
    </>
  );
}

/** Unsynced sales stay on this device and sync after the next sign-in. */
export function outboxSignOutWarning(): string | null {
  const n = outbox.all().length;
  return n ? `${n} sale(s) haven't synced yet. They stay on this device and sync after the next sign-in.` : null;
}
