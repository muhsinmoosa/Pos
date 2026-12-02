import { useState } from "react";
import { errorMessage } from "../../lib/api";
import { printHtml } from "../../lib/receipt";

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

/** Prints a document on the receipt printer, showing any printer error next to the button. */
export function PrintDocButton({ html, label = "Print", className }: { html: string; label?: string; className?: string }) {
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
            await printHtml(html);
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
