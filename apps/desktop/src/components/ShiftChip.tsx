import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { money } from "../lib/format";
import { useSession } from "../lib/session";

/** Top-bar chip: the caller's shift at this store (cash expected), or a nudge to open one. */
export function ShiftChip() {
  const { store, currency } = useSession();
  const sid = store?.id ?? "";
  const q = useQuery({ queryKey: ["shift", sid], queryFn: () => api.currentShift(sid), enabled: !!sid, refetchInterval: 60_000, retry: false });
  if (!store || q.isError || q.isLoading) return null;
  const sh = q.data;
  return (
    <Link to="/shifts" className={`badge ${sh ? "ok" : store.requireShift ? "danger" : ""}`} data-testid="shift-chip" title="Your shift">
      {sh ? `Shift open · ${money(sh.cashExpected, currency)} cash` : store.requireShift ? "Open a shift to take payments" : "No shift"}
    </Link>
  );
}
