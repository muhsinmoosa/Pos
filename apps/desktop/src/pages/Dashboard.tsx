import type { DashboardAlert } from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { ErrorBanner } from "../components/Notices";
import { api } from "../lib/api";
import { money } from "../lib/format";
import { useSession } from "../lib/session";

/** Where each alert's rows are shown in this app. */
const TARGET_PATHS: Record<string, string> = {
  "retail.inventory": "/inventory",
  "retail.batches": "/inventory",
  "retail.transfers": "/transfers",
  "restaurant.stock": "/restaurant/stock",
  "restaurant.indents": "/restaurant/central-kitchen",
  "restaurant.kitchen_transfers": "/restaurant/central-kitchen",
  "core.customers": "/customers",
  "core.shifts": "/shifts",
  "core.audit": "/audit",
};

export const alertPath = (a: DashboardAlert) => TARGET_PATHS[a.target];

const SEVERITY: Record<DashboardAlert["severity"], { cls: string; label: string }> = {
  critical: { cls: "danger", label: "Urgent" },
  warning: { cls: "warn", label: "Check" },
  info: { cls: "", label: "To do" },
};

/** The owner's and managers' home: today's sales and what needs attention (low stock, expiry, dues, cash…). Owners see
 * every location; a manager sees their own. */
export function DashboardPage() {
  const { business, store, stores, currency, can } = useSession();
  const bid = business!.id;
  const [picked, setStoreId] = useState("");
  // Only owners and admins may ask for every location; a manager always asks for their own.
  const storeId = can.admin ? picked : (store?.id ?? "");
  const enabled = can.admin || !!storeId;
  const alerts = useQuery({
    queryKey: ["alerts", bid, storeId],
    queryFn: () => api.alerts(bid, { storeId: storeId || undefined }),
    refetchInterval: 60_000,
    enabled,
  });
  const sales = useQuery({
    queryKey: ["dashboard-sales", bid, storeId],
    queryFn: () => api.salesReport(bid, { storeId: storeId || undefined }),
    refetchInterval: 60_000,
    enabled,
  });
  const m = (v: number) => money(v, currency);
  const own = stores.filter((s) => s.businessId === bid);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Dashboard</h1>
        <div className="spacer" />
        {can.admin && own.length > 1 && (
          <select aria-label="Location" value={storeId} onChange={(e) => setStoreId(e.target.value)}>
            <option value="">All locations</option>
            {own.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        )}
      </div>
      {sales.data && (
        <div className="cards">
          <div className="card">
            <div className="card-label">Sales today</div>
            <div className="card-value">{m(sales.data.net)}</div>
          </div>
          <div className="card">
            <div className="card-label">Bills</div>
            <div className="card-value">{sales.data.invoices}</div>
          </div>
          <div className="card">
            <div className="card-label">Average bill</div>
            <div className="card-value">{m(sales.data.averageBill)}</div>
          </div>
          <div className="card">
            <div className="card-label">Returns</div>
            <div className="card-value">{m(sales.data.returns)}</div>
          </div>
        </div>
      )}
      <h2>Needs attention</h2>
      <ErrorBanner error={alerts.error ?? sales.error} />
      <table className="table">
        <tbody>
          {alerts.data?.map((a, i) => {
            const path = alertPath(a);
            const sev = SEVERITY[a.severity] ?? SEVERITY.info;
            return (
              <tr key={`${a.module}:${a.kind}:${a.storeId}:${i}`}>
                <td style={{ width: 80 }}>
                  <span className={`badge ${sev.cls}`}>{sev.label}</span>
                </td>
                <td>
                  <div className="strong">{a.title}</div>
                  {a.detail && <div className="muted small">{a.detail}</div>}
                </td>
                <td className="small">{a.storeName || "All locations"}</td>
                <td className="num">{path && <Link to={path}>Open →</Link>}</td>
              </tr>
            );
          })}
          {alerts.data?.length === 0 && (
            <tr>
              <td className="empty">Nothing needs attention right now.</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
