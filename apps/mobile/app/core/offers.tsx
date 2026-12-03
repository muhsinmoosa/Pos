import { api } from "../../src/api";
import { ErrorText, ListRow, Screen, useLoad } from "../../src/core";
import { formatDateTime } from "../../src/format";
import { useStore } from "../../src/session";
import { Muted } from "../../src/ui";

/** Offers sent by WhatsApp/SMS and how far each has got (read-only: offers are written on the desktop). */
export default function Offers() {
  const { business } = useStore();
  const bid = business!.id;
  const q = useLoad(() => api.campaigns(bid, { limit: 100 }), [bid]);
  const status = { sending: "sending", done: "done", cancelled: "stopped" } as const;
  return (
    <Screen loading={q.loading} onRefresh={q.reload}>
      <ErrorText text={q.error} />
      {q.data && q.data.length === 0 ? <Muted>No offers sent yet. Write one on the desktop app under Offers.</Muted> : null}
      {(q.data ?? []).map((c) => (
        <ListRow
          key={c.id}
          title={`${c.name} · ${status[c.status]}`}
          sub={[formatDateTime(c.createdAt), `${c.sent} of ${c.recipients} sent`, c.failed + c.skipped ? `${c.failed + c.skipped} not sent` : ""]
            .filter(Boolean)
            .join(" · ")}
        />
      ))}
    </Screen>
  );
}
