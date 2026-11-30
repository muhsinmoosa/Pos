import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { idbClear } from "../offline/idb";
import { outbox, startOutboxSync, useOutbox } from "../offline/outbox";
import { useNewOnlineOrders, useOnlineOrdersOn } from "../lib/channels";
import { dateTime } from "../lib/format";
import { clearCachedMe, useSession } from "../lib/session";
import { Modal } from "./Modal";

interface NavItem {
  to: string;
  label: string;
  icon: string;
  need?: "manager" | "admin";
  /** Only when the store takes online orders. */
  online?: boolean;
}

const NAV: NavItem[] = [
  { to: "/register", label: "Register", icon: "🛒" },
  { to: "/sales", label: "Sales", icon: "🧾" },
  { to: "/online", label: "Online orders", icon: "🛵", online: true },
  { to: "/inventory", label: "Inventory", icon: "📦", need: "manager" },
  { to: "/reports", label: "Reports", icon: "📊", need: "manager" },
  { to: "/products", label: "Products", icon: "🏷️", need: "admin" },
  { to: "/settings", label: "Settings", icon: "⚙️", need: "admin" },
];

export function Layout() {
  const { me, stores, store, business, can, setStoreId } = useSession();
  const { signOut, offline, busy } = useAuth();
  const qc = useQueryClient();
  const pending = useOutbox();
  const [showOutbox, setShowOutbox] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => {
    startOutboxSync(() => void qc.invalidateQueries({ queryKey: ["sales"] }));
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, [qc]);

  const doSignOut = async () => {
    if (pending.length && !confirm(`${pending.length} sale(s) haven't synced yet. They stay on this device and sync after the next sign-in. Sign out?`)) return;
    clearCachedMe();
    qc.clear();
    await signOut();
    if (!pending.length) void idbClear();
  };

  const onlineOn = useOnlineOrdersOn(store?.id);
  const newOnline = useNewOnlineOrders(store?.id, onlineOn);
  const visible = NAV.filter((n) => (!n.need || can[n.need]) && (!n.online || onlineOn));
  const failed = pending.filter((p) => p.failed).length;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark small">POS</span>
          <span className="brand-name">{business?.name ?? "POS"}</span>
        </div>
        <nav>
          {visible.map((n) => (
            <NavLink key={n.to} to={n.to} className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}>
              <span className="nav-icon" aria-hidden>
                {n.icon}
              </span>
              {n.label}
              {n.online && newOnline > 0 && (
                <span className="badge warn small nav-count" title="New online orders">
                  {newOnline}
                </span>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="user" title={me.user.email}>
            {me.user.name || me.user.email}
          </div>
          {business && <div className="muted small">{business.limits.name} plan</div>}
          <button className="link" onClick={doSignOut} disabled={busy}>
            Sign out
          </button>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <label className="store-picker">
            <span className="muted small">Store</span>
            <select value={store?.id ?? ""} onChange={(e) => setStoreId(e.target.value)} disabled={stores.length < 2}>
              {stores.length === 0 && <option value="">No store</option>}
              {stores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} {s.code ? `(${s.code})` : ""}
                </option>
              ))}
            </select>
          </label>
          {store && <span className="badge">{store.role}</span>}
          <div className="spacer" />
          {(!online || offline) && <span className="badge danger">Offline</span>}
          {pending.length > 0 && (
            <button className={`badge ${failed ? "danger" : "warn"} clickable`} onClick={() => setShowOutbox(true)}>
              {pending.length - failed > 0 && `${pending.length - failed} sale${pending.length - failed === 1 ? "" : "s"} pending sync`}
              {failed > 0 && ` ${failed} failed`}
            </button>
          )}
        </header>
        <main className="content">
          <Outlet />
        </main>
      </div>
      {showOutbox && (
        <Modal title="Sales waiting to sync" onClose={() => setShowOutbox(false)} wide>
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
    </div>
  );
}
