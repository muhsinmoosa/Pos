import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { roleName } from "../lib/moduleCatalog";
import { clearCachedMe, useSession } from "../lib/session";
import { activeModules, capitalize, locationWord, visiblePages, type VisiblePage } from "../modules/registry";
import { idbClear } from "../offline/idb";
import { visibleCorePages } from "../pages/core";
import { ShiftChip } from "./ShiftChip";

/** App shell: sidebar with the nav of the turned-on modules the user may see, store picker, module status widgets. */
export function Layout() {
  const { me, stores, store, business, can, modules, setStoreId } = useSession();
  const { signOut, offline, busy } = useAuth();
  const qc = useQueryClient();
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);

  // Status widgets (e.g. the sales outbox) run for every module on in any of the user's businesses, so offline
  // work of another business keeps syncing.
  const statusModules = useMemo(
    () => activeModules([...new Set(me.businesses.flatMap((b) => b.modules ?? ["retail"]))]).filter((m) => m.TopbarStatus),
    [me.businesses],
  );

  const doSignOut = async () => {
    const warnings = statusModules.map((m) => m.signOutWarning?.()).filter(Boolean);
    if (warnings.length && !confirm(`${warnings.join("\n")}\nSign out?`)) return;
    clearCachedMe();
    qc.clear();
    await signOut();
    if (!warnings.length) void idbClear();
  };

  const pages = visiblePages(modules, can).filter((p) => p.nav);
  const groups = groupByModule(pages);
  const where = capitalize(locationWord(modules));
  const roles = store ? (can.admin ? [store.role] : store.roles?.length ? store.roles : [store.role]) : [];

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark small">POS</span>
          <span className="brand-name">{business?.name ?? "POS"}</span>
        </div>
        <nav>
          {groups.map(([name, items]) => (
            <div key={name} className="nav-group">
              {groups.length > 1 && <div className="nav-heading">{name}</div>}
              {items.map((n) => (
                <NavLink key={n.path} to={`/${n.path.replace(/\/\*$/, "")}`} className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}>
                  <span className="nav-icon" aria-hidden>
                    {n.nav!.icon}
                  </span>
                  {n.nav!.label}
                </NavLink>
              ))}
            </div>
          ))}
          <div className="nav-group">
            {groups.length > 0 && <div className="nav-heading">Business</div>}
            {visibleCorePages(can).map((p) => (
              <NavLink key={p.path} to={`/${p.path}`} className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}>
                <span className="nav-icon" aria-hidden>
                  {p.icon}
                </span>
                {p.label}
              </NavLink>
            ))}
          </div>
          {can.manager && (
            <div className="nav-group">
              <NavLink to="/settings" className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}>
                <span className="nav-icon" aria-hidden>
                  ⚙️
                </span>
                Settings
              </NavLink>
            </div>
          )}
        </nav>
        <div className="sidebar-foot">
          <div className="user" title={me.user.email}>
            {me.user.name || me.user.email}
          </div>
          {business && <div className="muted small">{business.plan === "pro" ? "Pro" : "Free"} plan</div>}
          <button className="link" onClick={doSignOut} disabled={busy}>
            Sign out
          </button>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <label className="store-picker">
            <span className="muted small">{where}</span>
            <select value={store?.id ?? ""} onChange={(e) => setStoreId(e.target.value)} disabled={stores.length < 2}>
              {stores.length === 0 && <option value="">No {where.toLowerCase()}</option>}
              {stores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} {s.code ? `(${s.code})` : ""}
                </option>
              ))}
            </select>
          </label>
          {roles.map((r) => (
            <span key={r} className="badge" data-testid="role-badge">
              {roleName(r)}
            </span>
          ))}
          <div className="spacer" />
          {(!online || offline) && <span className="badge danger">Offline</span>}
          {!offline && <ShiftChip />}
          {statusModules.map((m) => {
            const S = m.TopbarStatus!;
            return <S key={m.id} />;
          })}
        </header>
        <main className="content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

function groupByModule(pages: VisiblePage[]): [string, VisiblePage[]][] {
  const out = new Map<string, VisiblePage[]>();
  for (const p of pages) out.set(p.module.name, [...(out.get(p.module.name) ?? []), p]);
  return [...out];
}
