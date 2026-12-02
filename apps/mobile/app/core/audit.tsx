import { useState } from "react";
import { api } from "../../src/api";
import { ErrorText, ListRow, Screen, useLoad, useMoney } from "../../src/core";
import { formatDateTime } from "../../src/format";
import { useStore } from "../../src/session";
import { Chips } from "../../src/ui";

const ACTIONS = ["", "retail.", "restaurant.", "shift.", "customer.", "voucher.", "payment."] as const;

/** Voids, refunds, cash out, balance changes: who did them and who approved. */
export default function Audit() {
  const { business, me } = useStore();
  const bid = business!.id;
  const [action, setAction] = useState<(typeof ACTIONS)[number]>("");
  const q = useLoad(() => api.auditLog(bid, { action, limit: 100 }), [bid, action]);
  const { m } = useMoney();
  const storeName = (id: string | null) => me?.stores.find((s) => s.id === id)?.name ?? "";
  return (
    <Screen loading={q.loading} onRefresh={q.reload}>
      <Chips options={ACTIONS} value={action} onChange={setAction} labels={Object.fromEntries(ACTIONS.map((a) => [a, a ? a.slice(0, -1) : "all"]))} />
      <ErrorText text={q.error} />
      {(q.data ?? []).map((a) => (
        <ListRow
          key={a.id}
          title={`${a.action}${a.amount ? ` · ${m(a.amount)}` : ""}`}
          sub={[formatDateTime(a.createdAt), storeName(a.storeId), a.userName, a.approverName && `approved by ${a.approverName}`, a.detail].filter(Boolean).join(" · ")}
        />
      ))}
    </Screen>
  );
}
