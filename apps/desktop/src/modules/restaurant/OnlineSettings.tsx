import { ApiError, type OnlineConnection, type OnlineItem } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime } from "../../lib/format";
import { NoOutlet, platformName, useOnlineConnections, useOutlet } from "./common";

const PROVIDER_INFO: Record<string, { name: string; help: string; fields: string[]; needsRef: boolean }> = {
  urbanpiper: {
    name: "UrbanPiper",
    help: "Relays Swiggy and Zomato orders. Find the API username and key in UrbanPiper Atlas → Settings → API access, and the outlet's location ref ID in Atlas → Locations.",
    fields: ["username", "apiKey"],
    needsRef: true,
  },
  sandbox: {
    name: "Sandbox (test)",
    help: "Try online orders without a provider account: “Simulate order” makes test orders from the online menu. Nothing is sent anywhere.",
    fields: [],
    needsRef: false,
  },
};
const info = (p: string) => PROVIDER_INFO[p] ?? { name: p, help: "", fields: [], needsRef: false };
const FIELD_LABEL: Record<string, string> = { username: "API username", apiKey: "API key" };
const JOB_LABEL: Record<string, string> = { menu: "Menu sync", stock: "Availability", store_status: "Open / closed", order_status: "Order status" };

/** Swiggy / Zomato for this outlet: provider connections, open/close, menu sync and which dishes are listed. */
export function OnlineSettingsPage() {
  const { sid, store, perm } = useOutlet();
  const qc = useQueryClient();
  const conns = useOnlineConnections(sid);
  const providers = useQuery({
    queryKey: ["restaurant", "online", "providers", sid],
    queryFn: () => api.restaurant.onlineProviders(sid),
    enabled: !!sid && !!conns.data,
    staleTime: Infinity,
    retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2,
  });
  const [secret, setSecret] = useState<OnlineConnection | null>(null);
  const simulate = useMutation({
    mutationFn: () => api.restaurant.simulateOnlineOrder(sid),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["restaurant", "online", "orders", sid] }),
  });
  if (!store) return <NoOutlet />;
  if (conns.data === null)
    return (
      <div className="page">
        <div className="page-head">
          <h1>Online settings</h1>
        </div>
        <div className="empty">Online ordering (Swiggy, Zomato) is not turned on for this server.</div>
      </div>
    );
  const list = conns.data ?? [];
  const names = providers.data?.providers ?? list.map((c) => c.provider);
  const sandboxOn = list.some((c) => c.provider === "sandbox" && c.enabled);

  return (
    <div className="page">
      <div className="page-head">
        <h1>Online settings</h1>
        <span className="muted">{store.name} — pick another outlet in the top bar</span>
        <div className="spacer" />
        {sandboxOn && (
          <button onClick={() => simulate.mutate()} disabled={simulate.isPending} data-testid="simulate">
            Simulate order
          </button>
        )}
      </div>
      {simulate.isSuccess && <div className="banner">Test order created — see Online orders.</div>}
      <ErrorBanner error={conns.error ?? providers.error ?? simulate.error} />
      {secret?.webhookToken && <WebhookBox conn={secret} onDone={() => setSecret(null)} />}
      <h2>Connections</h2>
      {!perm.admin && <p className="muted small">Owners and admins connect providers; managers can open/close the outlet and sync the menu.</p>}
      <div className="grid2 top">
        {names.map((p) => (
          <ProviderPanel
            key={p}
            sid={sid}
            provider={p}
            platforms={providers.data?.platforms ?? ["swiggy", "zomato"]}
            conn={list.find((c) => c.provider === p) ?? null}
            onSecret={setSecret}
            timezone={store.timezone}
          />
        ))}
      </div>
      {list.length > 0 && <OnlineMenu sid={sid} />}
    </div>
  );
}

function Copy({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button className="small" onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true))}>
      {copied ? "Copied ✓" : label}
    </button>
  );
}

/** The webhook URL with its secret, shown once after connecting or rotating. */
function WebhookBox({ conn, onDone }: { conn: OnlineConnection; onDone: () => void }) {
  return (
    <div className="banner upgrade" data-testid="webhook-box">
      <strong>Webhook for {info(conn.provider).name}: copy it now</strong>
      <span>Paste it into the provider's webhook settings (orders, order status, rider status). The token is a secret and is shown only this once.</span>
      <div className="row">
        <code className="mono webhook-url">{conn.webhookUrl}</code>
        <Copy text={conn.webhookUrl} label="Copy URL" />
      </div>
      <div className="row">
        <span className="muted">Token</span>
        <code className="mono webhook-url">{conn.webhookToken}</code>
        <Copy text={conn.webhookToken ?? ""} label="Copy token" />
      </div>
      <div className="row">
        <button onClick={onDone}>Done</button>
      </div>
    </div>
  );
}

function ProviderPanel({
  sid,
  provider,
  platforms,
  conn,
  onSecret,
  timezone,
}: {
  sid: string;
  provider: string;
  platforms: string[];
  conn: OnlineConnection | null;
  onSecret: (c: OnlineConnection) => void;
  timezone: string;
}) {
  const { perm } = useOutlet();
  const qc = useQueryClient();
  const pi = info(provider);
  const [editing, setEditing] = useState(false);
  const [jobs, setJobs] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["restaurant", "online", "connections", sid] });
  const saved = (c: OnlineConnection) => {
    refresh();
    if (c.webhookToken) onSecret(c);
  };
  const rotate = useMutation({
    mutationFn: () =>
      api.restaurant.saveOnlineConnection(sid, provider, {
        platforms: conn!.platforms,
        locationRef: conn!.locationRef,
        enabled: conn!.enabled,
        rotateWebhookToken: true,
      }),
    onSuccess: saved,
  });
  const disconnect = useMutation({ mutationFn: () => api.restaurant.deleteOnlineConnection(sid, provider), onSuccess: refresh });
  const sync = useMutation({ mutationFn: () => api.restaurant.syncOnlineMenu(sid, provider), onSuccess: refresh });
  const open = useMutation({ mutationFn: (o: boolean) => api.restaurant.setOnlineStoreOpen(sid, provider, o), onSuccess: refresh });

  return (
    <div className="panel" data-testid={`provider-${provider}`}>
      <div className="row between">
        <h3>{pi.name}</h3>
        {conn ? (
          <span className={`badge ${conn.enabled ? "ok" : ""}`}>{conn.enabled ? "Connected" : "Disabled"}</span>
        ) : (
          <span className="badge">Not connected</span>
        )}
      </div>
      <p className="muted small">{pi.help}</p>
      {conn && (
        <dl className="kv">
          <dt>Platforms</dt>
          <dd>{conn.platforms.map(platformName).join(", ")}</dd>
          {conn.locationRef && (
            <>
              <dt>Location ref</dt>
              <dd className="mono">{conn.locationRef}</dd>
            </>
          )}
          <dt>Webhook URL</dt>
          <dd className="mono small">{conn.webhookUrl}</dd>
          <dt>Sync</dt>
          <dd>
            {conn.pendingJobs} pending
            {conn.failedJobs > 0 && <span className="error-text"> · {conn.failedJobs} failed</span>}
            {conn.lastError && <div className="error-text small">{conn.lastError}</div>}
          </dd>
          <dt>Updated</dt>
          <dd className="small">{dateTime(conn.updatedAt, timezone)}</dd>
        </dl>
      )}
      <ErrorBanner error={rotate.error ?? disconnect.error ?? sync.error ?? open.error} />
      {(sync.isSuccess || open.isSuccess) && <p className="ok-text small">Queued — it is sent within a minute.</p>}
      <div className="row">
        {perm.admin && (
          <button className={conn ? "" : "primary"} onClick={() => setEditing(true)}>
            {conn ? "Edit" : "Connect"}
          </button>
        )}
        {conn && (
          <>
            <button disabled={!conn.enabled || sync.isPending} onClick={() => sync.mutate()}>
              Sync menu now
            </button>
            <button disabled={!conn.enabled || open.isPending} onClick={() => open.mutate(true)}>
              Open on platforms
            </button>
            <button
              className="danger"
              disabled={!conn.enabled || open.isPending}
              onClick={() => confirm("Stop taking online orders until you open again?") && open.mutate(false)}
            >
              Close on platforms
            </button>
            <button onClick={() => setJobs(true)}>Activity</button>
            {perm.admin && (
              <>
                <button disabled={rotate.isPending} onClick={() => confirm("Make a new webhook URL? The old one stops working at once.") && rotate.mutate()}>
                  New webhook URL
                </button>
                <button
                  className="danger"
                  disabled={disconnect.isPending}
                  onClick={() => confirm(`Disconnect ${pi.name}?`) && disconnect.mutate()}
                >
                  Disconnect
                </button>
              </>
            )}
          </>
        )}
      </div>
      {editing && (
        <ConnectionForm
          sid={sid}
          provider={provider}
          platforms={platforms}
          conn={conn}
          onClose={() => setEditing(false)}
          onSaved={(c) => {
            setEditing(false);
            saved(c);
          }}
        />
      )}
      {jobs && conn && <JobsModal sid={sid} provider={provider} timezone={timezone} onClose={() => setJobs(false)} />}
    </div>
  );
}

function ConnectionForm({
  sid,
  provider,
  platforms,
  conn,
  onClose,
  onSaved,
}: {
  sid: string;
  provider: string;
  platforms: string[];
  conn: OnlineConnection | null;
  onClose: () => void;
  onSaved: (c: OnlineConnection) => void;
}) {
  const pi = info(provider);
  // A new connection doesn't know its provider's fields yet (only saved connections list them).
  const fields = conn?.credentialFields ?? pi.fields;
  const [selected, setSelected] = useState<string[]>(conn?.platforms ?? platforms);
  const [locationRef, setLocationRef] = useState(conn?.locationRef ?? "");
  const [enabled, setEnabled] = useState(conn?.enabled ?? true);
  const [creds, setCreds] = useState<Record<string, string>>({});
  const changingCreds = fields.some((f) => creds[f]?.trim());
  const save = useMutation({
    mutationFn: () =>
      api.restaurant.saveOnlineConnection(sid, provider, {
        platforms: selected,
        locationRef: locationRef.trim(),
        enabled,
        credentials: !conn || changingCreds ? Object.fromEntries(fields.map((f) => [f, creds[f]?.trim() ?? ""])) : undefined,
      }),
    onSuccess: onSaved,
  });
  const ok =
    selected.length > 0 &&
    (!pi.needsRef || locationRef.trim()) &&
    (conn?.hasCredentials ? !changingCreds || fields.every((f) => creds[f]?.trim()) : fields.every((f) => creds[f]?.trim()));

  return (
    <Modal
      title={`${conn ? "Edit" : "Connect"} ${pi.name}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!ok || save.isPending} onClick={() => save.mutate()}>
            Save
          </button>
        </>
      }
    >
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) save.mutate();
        }}
      >
        <div className="field span2">
          <span>Sell on</span>
          <div className="row">
            {platforms.map((p) => (
              <label key={p} className="check">
                <input
                  type="checkbox"
                  checked={selected.includes(p)}
                  onChange={(e) => setSelected((s) => (e.target.checked ? [...s, p] : s.filter((x) => x !== p)))}
                />
                {platformName(p)}
              </label>
            ))}
          </div>
        </div>
        {(pi.needsRef || conn?.locationRef) && (
          <label className="field span2">
            <span>Location ref ID (this outlet at {pi.name})</span>
            <input value={locationRef} onChange={(e) => setLocationRef(e.target.value)} autoFocus maxLength={100} />
          </label>
        )}
        {fields.map((f) => (
          <label key={f} className="field">
            <span>{FIELD_LABEL[f] ?? f}</span>
            <input
              type="password"
              autoComplete="off"
              value={creds[f] ?? ""}
              placeholder={conn?.hasCredentials ? "Saved — leave empty to keep" : ""}
              onChange={(e) => setCreds((c) => ({ ...c, [f]: e.target.value }))}
            />
          </label>
        ))}
        <label className="check span2">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Enabled (take orders and sync the menu)
        </label>
        <button type="submit" hidden />
        <div className="span2">
          <ErrorBanner error={save.error} />
        </div>
      </form>
    </Modal>
  );
}

function JobsModal({ sid, provider, timezone, onClose }: { sid: string; provider: string; timezone: string; onClose: () => void }) {
  const qc = useQueryClient();
  const jobs = useQuery({
    queryKey: ["restaurant", "online", "jobs", sid, provider],
    queryFn: () => api.restaurant.onlineJobs(sid, provider),
    refetchInterval: 5000,
  });
  const retry = useMutation({
    mutationFn: () => api.restaurant.retryOnlineJobs(sid, provider),
    onSuccess: () => {
      void jobs.refetch();
      void qc.invalidateQueries({ queryKey: ["restaurant", "online", "connections", sid] });
    },
  });
  const failed = jobs.data?.some((j) => j.status === "failed");
  return (
    <Modal
      title={`${info(provider).name} activity`}
      onClose={onClose}
      wide
      footer={
        <>
          {failed && (
            <button className="primary" disabled={retry.isPending} onClick={() => retry.mutate()}>
              Retry failed
            </button>
          )}
          <button onClick={onClose}>Close</button>
        </>
      }
    >
      <p className="muted">Recent calls to the provider. Failed calls are retried automatically with growing delays.</p>
      <ErrorBanner error={jobs.error ?? retry.error} />
      <table className="table compact">
        <thead>
          <tr>
            <th>Queued</th>
            <th>What</th>
            <th>Status</th>
            <th className="num">Attempts</th>
            <th>Error</th>
          </tr>
        </thead>
        <tbody>
          {jobs.data?.map((j) => (
            <tr key={j.id}>
              <td>{dateTime(j.createdAt, timezone)}</td>
              <td>{JOB_LABEL[j.kind] ?? j.kind}</td>
              <td>
                <span className={`badge ${j.status === "done" ? "ok" : j.status === "failed" ? "danger" : "warn"}`}>{j.status}</span>
              </td>
              <td className="num">{j.attempts}</td>
              <td className="error-text small">{j.lastError}</td>
            </tr>
          ))}
          {jobs.data?.length === 0 && (
            <tr>
              <td colSpan={5} className="muted">
                Nothing yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </Modal>
  );
}

/** Which dishes are listed online, and whether customers see them in stock right now. */
function OnlineMenu({ sid }: { sid: string }) {
  const { m } = useOutlet();
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [listedOnly, setListedOnly] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const key = ["restaurant", "online", "items", sid, search, listedOnly];
  const items = useQuery({
    queryKey: key,
    queryFn: () => api.restaurant.onlineItems(sid, { q: search || undefined, listed: listedOnly || undefined }),
  });
  const set = useMutation({
    mutationFn: (v: { it: OnlineItem; listed: boolean }) => api.restaurant.setOnlineListed(sid, v.it.itemId, v.listed),
    onSuccess: (it) => {
      qc.setQueryData<OnlineItem[]>(key, (old) => old?.map((x) => (x.itemId === it.itemId ? it : x)));
      void qc.invalidateQueries({ queryKey: ["restaurant", "online", "connections", sid] });
    },
  });
  const listed = items.data?.filter((i) => i.listed).length ?? 0;
  return (
    <section>
      <h2 style={{ marginTop: 24 }}>Online menu</h2>
      <p className="muted">
        Listed dishes are sent to the platforms about a minute after a change. A dish shows as sold out online when it is switched off
        under Stock → Dish availability or its ingredients run out.
      </p>
      <div className="filters">
        <input className="search" placeholder="Search dishes" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={listedOnly} onChange={(e) => setListedOnly(e.target.checked)} />
          Listed only
        </label>
        <span className="muted small">{listed} listed</span>
      </div>
      <ErrorBanner error={items.error ?? set.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Dish</th>
            <th>Code</th>
            <th>Category</th>
            <th className="num">Price</th>
            <th>Listed online</th>
            <th>Customers see</th>
          </tr>
        </thead>
        <tbody>
          {items.data?.map((it) => (
            <tr key={it.itemId}>
              <td className="strong">{it.name}</td>
              <td className="mono">{it.shortCode}</td>
              <td>{it.category}</td>
              <td className="num">{m(it.price)}</td>
              <td>
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={it.listed}
                    disabled={set.isPending}
                    onChange={(e) => set.mutate({ it, listed: e.target.checked })}
                    aria-label={`List ${it.name} online`}
                  />
                  <span />
                </label>
              </td>
              <td>{it.listed ? <span className={`badge ${it.inStock ? "ok" : "danger"}`}>{it.inStock ? "In stock" : "Sold out"}</span> : "—"}</td>
            </tr>
          ))}
          {items.data?.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No dishes.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}
