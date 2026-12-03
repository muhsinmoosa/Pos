import type { Business, Member, ModuleId, Store, StoreRole } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { Modal } from "../components/Modal";
import { ErrorBanner, LimitNotice, UpgradeNotice, UsageBadge } from "../components/Notices";
import { api, isPlanLimit } from "../lib/api";
import { dateTime, localTimezone } from "../lib/format";
import { limitModule, limitName, roleName, rolesFor, useModuleCatalog } from "../lib/moduleCatalog";
import { useSession } from "../lib/session";
import { activeModules, capitalize, locationWord, moduleById } from "../modules/registry";
import { DevicesTab, PinTab } from "./settings/Devices";
import { AccountingTab, EInvoiceTab, LoyaltyTab, MessagingTab, PaymentsTab } from "./settings/Growth";
import { TaxLegalTab } from "./settings/TaxLegal";

/**
 * Settings. Owners/admins see everything; store managers see staff, this device's printers and their PIN.
 */
export function SettingsPage() {
  const { business, modules, can } = useSession();
  if (!business) return <div className="empty">No business.</div>;
  const admin = can.admin;
  const moduleTabs = admin ? activeModules(modules).flatMap((m) => (m.settings ? [m.settings] : [])) : [];
  const home = admin ? "stores" : "staff";
  return (
    <div className="page">
      <div className="page-head">
        <h1>Settings</h1>
        <span className="muted">{business.name}</span>
      </div>
      <nav className="tabs">
        {admin && <NavLink to="stores">{capitalize(locationWord(modules, true))}</NavLink>}
        <NavLink to="staff">Staff</NavLink>
        {admin && <NavLink to="business">Business</NavLink>}
        {admin && <NavLink to="tax">Tax &amp; legal</NavLink>}
        {admin && <NavLink to="loyalty">Loyalty</NavLink>}
        {admin && <NavLink to="messages">Messages</NavLink>}
        {admin && <NavLink to="einvoice">E-invoice</NavLink>}
        {admin && <NavLink to="accounting">Accounting</NavLink>}
        {admin && <NavLink to="payments">Payments</NavLink>}
        {business.role && <NavLink to="modules">Modules</NavLink>}
        {moduleTabs.map((t) => (
          <NavLink key={t.path} to={`m/${t.path}`}>
            {t.label}
          </NavLink>
        ))}
        {admin && <NavLink to="plan">Plan</NavLink>}
        <NavLink to="devices">Devices</NavLink>
        <NavLink to="pin">My PIN</NavLink>
      </nav>
      <Routes>
        <Route index element={<Navigate to={home} replace />} />
        {admin && <Route path="stores" element={<StoresTab business={business} />} />}
        <Route path="staff" element={<StaffTab business={business} />} />
        {admin && <Route path="business" element={<BusinessTab business={business} />} />}
        {admin && <Route path="tax" element={<TaxLegalTab business={business} />} />}
        {admin && <Route path="loyalty" element={<LoyaltyTab business={business} />} />}
        {admin && <Route path="messages" element={<MessagingTab business={business} />} />}
        {admin && <Route path="einvoice" element={<EInvoiceTab business={business} />} />}
        {admin && <Route path="accounting" element={<AccountingTab business={business} />} />}
        {admin && <Route path="payments" element={<PaymentsTab business={business} />} />}
        {business.role && <Route path="modules" element={<ModulesTab business={business} />} />}
        {moduleTabs.map((t) => (
          <Route key={t.path} path={`m/${t.path}`} element={t.element} />
        ))}
        {admin && <Route path="plan" element={<PlanTab business={business} />} />}
        <Route path="devices" element={<DevicesTab />} />
        <Route path="pin" element={<PinTab business={business} />} />
      </Routes>
    </div>
  );
}

// ---------- Stores ----------

function StoresTab({ business }: { business: Business }) {
  const { reloadMe, modules } = useSession();
  const stores = useQuery({ queryKey: ["stores", business.id], queryFn: () => api.stores(business.id) });
  const [editing, setEditing] = useState<Store | "new" | null>(null);
  const word = locationWord(modules);

  return (
    <section>
      <div className="section-head">
        <UsageBadge business={business} limit="stores" />
        <div className="spacer" />
        <button className="primary" onClick={() => setEditing("new")}>
          + Add {word}
        </button>
      </div>
      <LimitNotice business={business} limit="stores" />
      <ErrorBanner error={stores.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Code</th>
            <th>Address</th>
            <th>Phone</th>
            <th>Timezone</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {stores.data?.map((s) => (
            <tr key={s.id}>
              <td className="strong">{s.name}</td>
              <td className="mono">{s.code}</td>
              <td>{s.address}</td>
              <td>{s.phone}</td>
              <td>{s.timezone}</td>
              <td>
                <button className="small" onClick={() => setEditing(s)}>
                  Edit
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing && (
        <StoreForm
          business={business}
          store={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void stores.refetch();
            void reloadMe();
          }}
        />
      )}
    </section>
  );
}

function StoreForm({
  business,
  store,
  onClose,
  onSaved,
}: {
  business: Business;
  store: Store | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { modules } = useSession();
  const word = locationWord(modules);
  const [f, setF] = useState({
    name: store?.name ?? "",
    code: store?.code ?? "",
    address: store?.address ?? "",
    phone: store?.phone ?? "",
    timezone: store?.timezone ?? localTimezone(),
  });
  const set = (k: keyof typeof f, v: string) => setF((x) => ({ ...x, [k]: v }));
  const m = useMutation({
    mutationFn: () => {
      const body = {
        region: store?.region ?? "",
        taxId: store?.taxId ?? "",
        foodLicence: store?.foodLicence ?? "",
        requireShift: store?.requireShift ?? false,
        ...f,
        name: f.name.trim(),
        code: f.code.trim().toUpperCase(),
      };
      return store ? api.updateStore(store.id, body) : api.createStore(business.id, body);
    },
    onSuccess: onSaved,
  });
  return (
    <Modal
      title={store ? `Edit ${store.name}` : `Add ${word}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!f.name.trim() || m.isPending} onClick={() => m.mutate()}>
            Save
          </button>
        </>
      }
    >
      {isPlanLimit(m.error) ? (
        <UpgradeNotice limit={m.error.body.limit} max={m.error.body.max} />
      ) : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            if (f.name.trim()) m.mutate();
          }}
        >
          <label className="field">
            <span>Name</span>
            <input value={f.name} onChange={(e) => set("name", e.target.value)} required autoFocus />
          </label>
          <label className="field">
            <span>Code (on receipts)</span>
            <input value={f.code} onChange={(e) => set("code", e.target.value)} placeholder="MAIN" maxLength={12} />
          </label>
          <label className="field span2">
            <span>Address</span>
            <input value={f.address} onChange={(e) => set("address", e.target.value)} />
          </label>
          <label className="field">
            <span>Phone</span>
            <input value={f.phone} onChange={(e) => set("phone", e.target.value)} />
          </label>
          <label className="field">
            <span>Timezone</span>
            <input value={f.timezone} onChange={(e) => set("timezone", e.target.value)} />
          </label>
          <button type="submit" hidden />
          <div className="span2">
            <ErrorBanner error={m.error} />
          </div>
        </form>
      )}
    </Modal>
  );
}

// ---------- Staff ----------

function StaffTab({ business }: { business: Business }) {
  const { stores, store, modules } = useSession();
  const businessStores = stores.filter((s) => s.businessId === business.id);
  const [sid, setSid] = useState(store?.businessId === business.id ? store.id : businessStores[0]?.id ?? "");
  const isBizAdmin = !!business.role;
  const word = locationWord(modules);

  return (
    <div className="grid2 top">
      {isBizAdmin && <BusinessAdminsPanel business={business} />}
      <div>
        <label className="field">
          <span>{capitalize(word)}</span>
          <select value={sid} onChange={(e) => setSid(e.target.value)}>
            {businessStores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {sid && <StoreStaffPanel key={sid} sid={sid} />}
      </div>
    </div>
  );
}

function BusinessAdminsPanel({ business }: { business: Business }) {
  const qc = useQueryClient();
  const { me } = useSession();
  const queryKey = ["bizMembers", business.id];
  const members = useQuery({ queryKey, queryFn: () => api.businessMembers(business.id) });
  const [email, setEmail] = useState("");
  const addM = useMutation({
    mutationFn: () => api.addBusinessMember(business.id, email.trim(), "admin"),
    onSuccess: () => {
      setEmail("");
      void qc.invalidateQueries({ queryKey });
    },
  });
  const removeM = useMutation({
    mutationFn: (uid: string) => api.removeBusinessMember(business.id, uid),
    onSuccess: () => qc.invalidateQueries({ queryKey }),
  });
  return (
    <section className="panel">
      <h2>Business admins</h2>
      <p className="muted small">Admins manage every location, the turned-on modules, staff and settings.</p>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (email.trim()) addM.mutate();
        }}
      >
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" required />
        <button className="primary" disabled={addM.isPending}>
          Add admin
        </button>
      </form>
      <p className="muted small">They sign in with this email; the account is linked on first sign-in.</p>
      <ErrorBanner error={addM.error ?? removeM.error ?? members.error} />
      <table className="table compact">
        <tbody>
          {members.data?.map((mb) => (
            <tr key={mb.userId}>
              <td>
                <PersonCell mb={mb} />
              </td>
              <td>
                <span className="badge">{roleName(mb.role)}</span>
              </td>
              <td className="muted small">{dateTime(mb.createdAt)}</td>
              <td>
                {mb.role !== "owner" && mb.userId !== me.user.id && (
                  <button className="small danger" onClick={() => confirm(`Remove ${mb.email}?`) && removeM.mutate(mb.userId)}>
                    Remove
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function PersonCell({ mb }: { mb: Member }) {
  return (
    <>
      <div className="strong">{mb.name || mb.email}</div>
      {mb.name && <div className="muted small">{mb.email}</div>}
    </>
  );
}

/** Store staff: each person holds one or more roles (core manager + the turned-on modules' roles). */
function StoreStaffPanel({ sid }: { sid: string }) {
  const qc = useQueryClient();
  const { me, modules } = useSession();
  const catalog = useModuleCatalog();
  const roles = rolesFor(modules, catalog);
  const queryKey = ["storeMembers", sid];
  const members = useQuery({ queryKey, queryFn: () => api.storeMembers(sid) });
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<StoreRole>(roles.find((r) => !r.elevated)?.id ?? roles[0]?.id ?? "manager");
  const refresh = () => qc.invalidateQueries({ queryKey });
  const addM = useMutation({
    mutationFn: ({ email, role }: { email: string; role: StoreRole }) => api.addStoreMember(sid, email, role),
    onSuccess: () => {
      setEmail("");
      void refresh();
    },
  });
  const removeM = useMutation({
    mutationFn: ({ uid, role }: { uid: string; role?: StoreRole }) => api.removeStoreMember(sid, uid, role),
    onSuccess: refresh,
  });
  const known = new Set(roles.map((r) => r.id));

  return (
    <section className="panel">
      <h2>Staff here</h2>
      <ul className="role-help muted small">
        {roles.map((r) => (
          <li key={r.id}>
            <strong>{r.name}</strong>: {r.description}
          </li>
        ))}
      </ul>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (email.trim()) addM.mutate({ email: email.trim(), role });
        }}
      >
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" required />
        <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <button className="primary" disabled={addM.isPending}>
          Add
        </button>
      </form>
      <p className="muted small">They sign in with this email. Adding someone who is already here gives them one more role.</p>
      <ErrorBanner error={addM.error ?? removeM.error ?? members.error} />
      <table className="table compact">
        <tbody>
          {members.data?.map((mb) => {
            const held = (mb.roles?.length ? mb.roles : [mb.role]) as string[];
            const isBizRole = held.some((r) => r === "owner" || r === "admin");
            const addable = roles.filter((r) => !held.includes(r.id));
            const self = mb.userId === me.user.id;
            return (
              <tr key={mb.userId}>
                <td>
                  <PersonCell mb={mb} />
                </td>
                <td>
                  <div className="chips">
                    {held.map((r) => (
                      <span key={r} className={`chip${known.has(r) || isBizRole ? "" : " muted"}`} data-testid="role-chip">
                        {roleName(r, catalog)}
                        {!isBizRole && !self && held.length > 1 && (
                          <button
                            className="chip-x"
                            aria-label={`Remove ${roleName(r, catalog)} role`}
                            disabled={removeM.isPending}
                            onClick={() => removeM.mutate({ uid: mb.userId, role: r })}
                          >
                            ×
                          </button>
                        )}
                      </span>
                    ))}
                    {!isBizRole && addable.length > 0 && (
                      <select
                        className="chip-add"
                        value=""
                        aria-label="Add role"
                        disabled={addM.isPending}
                        onChange={(e) => e.target.value && addM.mutate({ email: mb.email, role: e.target.value })}
                      >
                        <option value="">+ role</option>
                        {addable.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </td>
                <td>
                  {!isBizRole && !self && (
                    <button
                      className="small danger"
                      onClick={() => confirm(`Remove ${mb.email} from this ${locationWord(modules)}?`) && removeM.mutate({ uid: mb.userId })}
                    >
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
          {members.data?.length === 0 && (
            <tr>
              <td className="empty">No staff yet.</td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

// ---------- Modules ----------

function ModulesTab({ business }: { business: Business }) {
  const { reloadMe } = useSession();
  const catalog = useModuleCatalog();
  const [err, setErr] = useState<unknown>(null);
  const toggle = useMutation({
    mutationFn: ({ id, on }: { id: ModuleId; on: boolean }) =>
      on ? api.enableModule(business.id, id) : api.disableModule(business.id, id),
    onSuccess: () => {
      setErr(null);
      void reloadMe();
    },
    onError: setErr,
  });
  const enabled = business.modules ?? [];
  return (
    <section>
      <p className="muted">
        Turn on what this business does. Turning a module off hides its screens and keeps its data; a business keeps at
        least one module on.
      </p>
      <ErrorBanner error={err} />
      <div className="module-cards">
        {catalog
          .filter((m) => m.id !== "core")
          .map((info) => {
            const app = moduleById(info.id);
            const on = enabled.includes(info.id as ModuleId);
            const last = on && enabled.length <= 1;
            return (
              <div key={info.id} className={`module-card${on ? " active" : ""}`} data-testid={`module-${info.id}`}>
                <div className="module-icon">{app?.onboarding?.icon ?? "🧩"}</div>
                <div className="grow">
                  <div className="strong">
                    {app?.onboarding?.title ?? info.name} {on && <span className="badge ok">On</span>}
                  </div>
                  <div className="muted small">{app?.onboarding?.blurb ?? info.description}</div>
                  {!app && <div className="warn-text small">Not available in this app version yet.</div>}
                </div>
                <button
                  className={on ? "danger" : "primary"}
                  disabled={toggle.isPending || last || (!on && !app)}
                  title={last ? "A business keeps at least one module on" : undefined}
                  onClick={() =>
                    (on ? confirm(`Turn off ${info.name}? Its screens are hidden; data is kept.`) : true) &&
                    toggle.mutate({ id: info.id as ModuleId, on: !on })
                  }
                >
                  {on ? "Turn off" : "Turn on"}
                </button>
              </div>
            );
          })}
      </div>
    </section>
  );
}

// ---------- Business ----------

function BusinessTab({ business }: { business: Business }) {
  const { reloadMe } = useSession();
  const [name, setName] = useState(business.name);
  const [pit, setPit] = useState(business.pricesIncludeTax);
  const [footer, setFooter] = useState(business.receiptFooter);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    setName(business.name);
    setPit(business.pricesIncludeTax);
    setFooter(business.receiptFooter);
  }, [business]);
  const m = useMutation({
    mutationFn: () => api.updateBusiness(business.id, { ...business, name: name.trim(), pricesIncludeTax: pit, receiptFooter: footer }),
    onSuccess: () => {
      setSaved(true);
      void reloadMe();
    },
  });
  const readOnly = !business.role;
  return (
    <form
      className="panel narrow"
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        m.mutate();
      }}
    >
      {readOnly && <div className="banner">Only business owners and admins can change these settings.</div>}
      <fieldset disabled={readOnly}>
        <label className="field">
          <span>Business name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <label className="field">
          <span>Currency</span>
          <input value={business.currency} disabled />
        </label>
        <label className="check">
          <input type="checkbox" checked={pit} onChange={(e) => setPit(e.target.checked)} />
          Prices include tax
        </label>
        <label className="field">
          <span>Receipt footer</span>
          <textarea rows={3} value={footer} onChange={(e) => setFooter(e.target.value)} placeholder="Thank you! GSTIN …, returns within 7 days" />
        </label>
        <div className="row">
          <button className="primary" disabled={m.isPending || !name.trim()}>
            Save
          </button>
          {saved && <span className="ok-text">Saved</span>}
        </div>
      </fieldset>
      <ErrorBanner error={m.error} />
    </form>
  );
}

// ---------- Plan ----------

function PlanTab({ business }: { business: Business }) {
  const plans = useQuery({ queryKey: ["plans"], queryFn: () => api.plans(), staleTime: Infinity });
  const catalog = useModuleCatalog();
  const { modules } = useSession();
  const fmt = (v: number | null | undefined) => (v == null ? "Unlimited" : String(v));
  // Limits of the core and the turned-on modules, in catalog order (then any others the server sends).
  const relevant = (keys: string[]) => {
    const order = catalog.flatMap((m) => m.limits.map((l) => l.key));
    return keys
      .filter((k) => {
        const mod = limitModule(k);
        return mod === "core" || modules.includes(mod as ModuleId);
      })
      .sort((a, b) => (order.indexOf(a) + 1 || 999) - (order.indexOf(b) + 1 || 999));
  };
  const list = plans.data ?? [{ id: business.plan, name: business.plan === "pro" ? "Pro" : "Free", limits: business.limits }];
  return (
    <section>
      <ErrorBanner error={plans.error} />
      <div className="plans">
        {list.map((p) => {
          const current = p.id === business.plan;
          const keys = relevant(Object.keys(p.limits ?? {}));
          return (
            <div key={p.id} className={`plan-card${current ? " current" : ""}`} data-testid={`plan-${p.id}`}>
              <div className="plan-name">
                {p.name} {current && <span className="badge ok">Current plan</span>}
              </div>
              <ul>
                {keys.map((k) => (
                  <li key={k}>
                    <strong>{fmt(p.limits[k])}</strong> {limitName(k, catalog).toLowerCase().replace(p.limits[k] === 1 ? /s$/ : /$^/, "")}
                  </li>
                ))}
                <li>Every screen of the modules you turn on</li>
                <li>Desktop (Windows, macOS, Linux), web and mobile apps</li>
              </ul>
              {current && (
                <div className="usage">
                  {relevant(Object.keys({ ...business.limits, ...business.usage })).map((k) => (
                    <UsageBar key={k} label={limitName(k, catalog)} used={business.usage?.[k] ?? 0} max={business.limits?.[k] ?? null} />
                  ))}
                </div>
              )}
              {!current && p.id === "pro" && (
                <div className="banner upgrade">
                  <strong>Upgrade to Pro</strong>
                  <span>Online upgrades are coming soon — contact us to switch your business to Pro.</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function UsageBar({ label, used, max }: { label: string; used: number; max: number | null }) {
  const pct = max ? Math.min(100, (used / max) * 100) : 0;
  return (
    <div className="usage-row">
      <div className="row between">
        <span>{label}</span>
        <span className="strong">
          {used}
          {max != null ? ` / ${max}` : ""}
        </span>
      </div>
      {max != null && (
        <div className="meter">
          <div className={`meter-fill ${pct >= 100 ? "danger" : pct >= 80 ? "warn" : ""}`} style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}
