import type { Business, Member, PlanInfo, Store } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { Modal } from "../components/Modal";
import { ErrorBanner, UpgradeNotice, UsageBadge } from "../components/Notices";
import { api, isPlanLimit } from "../lib/api";
import { useChannels } from "../lib/channels";
import { dateTime, localTimezone } from "../lib/format";
import { useSession } from "../lib/session";
import { OnlineSettingsTab } from "./OnlineSettings";

export function SettingsPage() {
  const { business, store } = useSession();
  const channels = useChannels(store?.id);
  if (!business) return <div className="empty">No business.</div>;
  // The online orders module is optional on the server: null = off.
  const online = !!store && channels.data !== null && channels.data !== undefined;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Settings</h1>
        <span className="muted">{business.name}</span>
      </div>
      <nav className="tabs">
        <NavLink to="stores">Stores</NavLink>
        <NavLink to="staff">Staff</NavLink>
        <NavLink to="business">Business</NavLink>
        {online && <NavLink to="online">Online orders</NavLink>}
        <NavLink to="plan">Plan</NavLink>
      </nav>
      <Routes>
        <Route index element={<Navigate to="stores" replace />} />
        <Route path="stores" element={<StoresTab business={business} />} />
        <Route path="staff" element={<StaffTab business={business} />} />
        <Route path="business" element={<BusinessTab business={business} />} />
        {online && store && <Route path="online" element={<OnlineSettingsTab store={store} />} />}
        <Route path="plan" element={<PlanTab business={business} />} />
      </Routes>
    </div>
  );
}

// ---------- Stores ----------

function StoresTab({ business }: { business: Business }) {
  const { reloadMe } = useSession();
  const stores = useQuery({ queryKey: ["stores", business.id], queryFn: () => api.stores(business.id) });
  const [editing, setEditing] = useState<Store | "new" | null>(null);
  const atLimit = business.limits.maxStores != null && business.usage.stores >= business.limits.maxStores;

  return (
    <section>
      <div className="section-head">
        <UsageBadge business={business} kind="stores" />
        <div className="spacer" />
        <button className="primary" onClick={() => setEditing("new")}>
          + Add store
        </button>
      </div>
      {atLimit && <UpgradeNotice limit="stores" max={business.limits.maxStores ?? undefined} />}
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
      const body = { ...f, name: f.name.trim(), code: f.code.trim().toUpperCase() };
      return store ? api.updateStore(store.id, body) : api.createStore(business.id, body);
    },
    onSuccess: onSaved,
  });
  return (
    <Modal
      title={store ? `Edit ${store.name}` : "Add store"}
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
  const { stores, store } = useSession();
  const businessStores = stores.filter((s) => s.businessId === business.id);
  const [sid, setSid] = useState(store?.id ?? businessStores[0]?.id ?? "");
  const isBizAdmin = !!business.role;

  return (
    <div className="grid2 top">
      {isBizAdmin && (
        <MembersPanel
          title="Business admins"
          help="Admins manage all stores, products, staff and settings."
          queryKey={["bizMembers", business.id]}
          load={() => api.businessMembers(business.id)}
          add={(email) => api.addBusinessMember(business.id, email, "admin")}
          remove={(uid) => api.removeBusinessMember(business.id, uid)}
          roles={["admin"]}
        />
      )}
      <div>
        <label className="field">
          <span>Store</span>
          <select value={sid} onChange={(e) => setSid(e.target.value)}>
            {businessStores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {sid && (
          <MembersPanel
            key={sid}
            title="Store staff"
            help="Managers handle inventory and reports; cashiers use the register and see sales."
            queryKey={["storeMembers", sid]}
            load={() => api.storeMembers(sid)}
            add={(email, role) => api.addStoreMember(sid, email, role as "manager" | "cashier")}
            remove={(uid) => api.removeStoreMember(sid, uid)}
            roles={["cashier", "manager"]}
          />
        )}
      </div>
    </div>
  );
}

function MembersPanel({
  title,
  help,
  queryKey,
  load,
  add,
  remove,
  roles,
}: {
  title: string;
  help: string;
  queryKey: string[];
  load: () => Promise<Member[]>;
  add: (email: string, role: string) => Promise<Member>;
  remove: (uid: string) => Promise<void>;
  roles: string[];
}) {
  const qc = useQueryClient();
  const { me } = useSession();
  const members = useQuery({ queryKey, queryFn: load });
  const [email, setEmail] = useState("");
  const [role, setRole] = useState(roles[0]);
  const addM = useMutation({
    mutationFn: () => add(email.trim(), role),
    onSuccess: () => {
      setEmail("");
      void qc.invalidateQueries({ queryKey });
    },
  });
  const removeM = useMutation({ mutationFn: remove, onSuccess: () => qc.invalidateQueries({ queryKey }) });

  return (
    <section className="panel">
      <h2>{title}</h2>
      <p className="muted small">{help}</p>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (email.trim()) addM.mutate();
        }}
      >
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" required />
        {roles.length > 1 && (
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            {roles.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        )}
        <button className="primary" disabled={addM.isPending}>
          Add
        </button>
      </form>
      <p className="muted small">They sign in with this email; the account is linked on first sign-in.</p>
      <ErrorBanner error={addM.error ?? removeM.error ?? members.error} />
      <table className="table compact">
        <tbody>
          {members.data?.map((mb) => (
            <tr key={mb.userId}>
              <td>
                <div className="strong">{mb.name || mb.email}</div>
                {mb.name && <div className="muted small">{mb.email}</div>}
              </td>
              <td>
                <span className="badge">{mb.role}</span>
              </td>
              <td className="muted small">{dateTime(mb.createdAt)}</td>
              <td>
                {mb.role !== "owner" && mb.userId !== me.user.id && (
                  <button
                    className="small danger"
                    onClick={() => confirm(`Remove ${mb.email}?`) && removeM.mutate(mb.userId)}
                  >
                    Remove
                  </button>
                )}
              </td>
            </tr>
          ))}
          {members.data?.length === 0 && (
            <tr>
              <td className="empty">No members yet.</td>
            </tr>
          )}
        </tbody>
      </table>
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
    mutationFn: () => api.updateBusiness(business.id, { name: name.trim(), pricesIncludeTax: pit, receiptFooter: footer }),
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
  const fmt = (v: number | null) => (v == null ? "Unlimited" : String(v));
  return (
    <section>
      <ErrorBanner error={plans.error} />
      <div className="plans">
        {(plans.data ?? fallbackPlans).map((p) => {
          const current = p.id === business.plan;
          return (
            <div key={p.id} className={`plan-card${current ? " current" : ""}`}>
              <div className="plan-name">
                {p.name} {current && <span className="badge ok">Current plan</span>}
              </div>
              <ul>
                <li>
                  <strong>{fmt(p.maxStores)}</strong> store{p.maxStores === 1 ? "" : "s"}
                </li>
                <li>
                  <strong>{fmt(p.maxActiveProducts)}</strong> active products
                </li>
                <li>Register, inventory, sales, refunds and daily reports</li>
                <li>Desktop (Windows, macOS, Linux), web and mobile apps</li>
              </ul>
              {current && (
                <div className="usage">
                  <UsageBar label="Stores" used={business.usage.stores} max={p.maxStores} />
                  <UsageBar label="Active products" used={business.usage.activeProducts} max={p.maxActiveProducts} />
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

const fallbackPlans: PlanInfo[] = [
  { id: "free", name: "Free", maxStores: 1, maxActiveProducts: 100 },
  { id: "pro", name: "Pro", maxStores: null, maxActiveProducts: null },
];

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
