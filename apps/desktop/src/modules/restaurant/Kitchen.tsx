import type { KOT } from "@pos/api-client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { minutesSince, qty } from "../../lib/format";
import { readJSON, writeJSON } from "../../lib/storage";
import { kotLabel, kotTone, NoOutlet, platformName, typeLabel, useBeepOnNew, useNow, useOutlet } from "./common";
import { useMenu } from "./OrderScreen";
import { lineDetail } from "./print";

const STATION_KEY = "pos.restaurant.kdsStation";

/** Kitchen display: active tickets, oldest first, refreshed every 5 s with a beep for new ones. */
export function KitchenPage() {
  const { sid, store, perm } = useOutlet();
  const now = useNow(5_000);
  const [station, setStationState] = useState<string>(() => readJSON<string>(STATION_KEY, ""));
  const setStation = (s: string) => {
    setStationState(s);
    writeJSON(STATION_KEY, s);
  };
  const menu = useMenu(sid);
  const stations = useMemo(() => [...new Set((menu.data ?? []).map((i) => i.station.toLowerCase()).filter(Boolean))].sort(), [menu.data]);
  const kots = useQuery({
    queryKey: ["restaurant", "kots", sid, station],
    queryFn: () => api.restaurant.kots(sid, { station: station || undefined }),
    enabled: !!sid,
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  });
  const move = useMutation({
    mutationFn: (v: { id: string; status: "preparing" | "ready" | "served" }) => api.restaurant.setKOTStatus(sid, v.id, v.status),
    onSuccess: () => void kots.refetch(),
  });
  useBeepOnNew(useMemo(() => kots.data?.filter((k) => k.status === "new").map((k) => k.id), [kots.data]));
  if (!store) return <NoOutlet />;

  const list = kots.data ?? [];
  const cooking = list.filter((k) => k.status === "new" || k.status === "preparing");
  const ready = list.filter((k) => k.status === "ready");

  return (
    <div className="page kds">
      <div className="page-head">
        <h1>Kitchen</h1>
        <span className="muted">
          {cooking.length} to cook · {ready.length} ready
        </span>
        <div className="spacer" />
        <div className="seg">
          <button className={station === "" ? "active" : ""} onClick={() => setStation("")}>
            All stations
          </button>
          {stations.map((s) => (
            <button key={s} className={station === s ? "active" : ""} onClick={() => setStation(s)}>
              {s.charAt(0).toUpperCase() + s.slice(1)}
            </button>
          ))}
        </div>
      </div>
      <ErrorBanner error={kots.error ?? move.error} />
      <div className="kds-cols">
        <section>
          <h3>To cook</h3>
          <div className="kds-grid" data-testid="kds-cooking">
            {cooking.map((k) => (
              <Ticket key={k.id} k={k} now={now}>
                {perm.cook && k.status === "new" && (
                  <button className="lg" disabled={move.isPending} onClick={() => move.mutate({ id: k.id, status: "preparing" })}>
                    Start
                  </button>
                )}
                {perm.cook && (
                  <button className="primary lg" disabled={move.isPending} onClick={() => move.mutate({ id: k.id, status: "ready" })}>
                    Ready
                  </button>
                )}
              </Ticket>
            ))}
            {kots.data && cooking.length === 0 && <div className="empty">Nothing to cook. New tickets appear here with a beep.</div>}
          </div>
        </section>
        <section className="kds-ready">
          <h3>Ready</h3>
          <div className="kds-grid" data-testid="kds-ready">
            {ready.map((k) => (
              <Ticket key={k.id} k={k} now={now}>
                {perm.take && k.orderType !== "online" ? (
                  <button className="primary" disabled={move.isPending} onClick={() => move.mutate({ id: k.id, status: "served" })}>
                    Served
                  </button>
                ) : (
                  <span className="muted small">{k.orderType === "online" ? "Waiting for the rider" : "Waiting for the waiter"}</span>
                )}
              </Ticket>
            ))}
            {kots.data && ready.length === 0 && <div className="empty small">—</div>}
          </div>
        </section>
      </div>
    </div>
  );
}

function Ticket({ k, now, children }: { k: KOT; now: number; children: ReactNode }) {
  const mins = minutesSince(k.createdAt, now);
  const late = k.status === "ready" ? "" : mins > 20 ? "late2" : mins > 10 ? "late1" : "";
  const where = k.tableName ? `Table ${k.tableName}` : k.orderType === "online" ? platformName(k.channel) : typeLabel[k.orderType];
  return (
    <article className={`kds-card ${k.status} ${late}`} data-testid="kds-card">
      <header>
        <div>
          <div className="kds-where">{where}</div>
          <div className="muted small">
            KOT #{k.number} · order {k.orderNumber} · {k.station}
            {k.course > 0 && <span className="badge small">Course {k.course}</span>}
          </div>
        </div>
        <div className="kds-time">
          <span className={`badge ${kotTone[k.status]}`}>{kotLabel[k.status]}</span>
          <strong>{mins}′</strong>
        </div>
      </header>
      <ul>
        {k.lines.map((l, i) => (
          <li key={i} className={l.voided ? "voided" : ""}>
            <span className="kds-qty">{qty(l.quantity)}</span>
            <span>
              {l.name}
              {l.seat > 0 && <span className="muted small"> · seat {l.seat}</span>}
              {lineDetail(l) && <div className="kds-note">{lineDetail(l)}</div>}
              {l.note && <div className="kds-note">» {l.note}</div>}
            </span>
          </li>
        ))}
      </ul>
      <footer>{children}</footer>
    </article>
  );
}
