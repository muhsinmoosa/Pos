import type { ChannelConnection, ChannelPlatform, ChannelProvider, Store } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../components/Modal";
import { ErrorBanner } from "../components/Notices";
import { api } from "../lib/api";
import { useChannels } from "../lib/channels";
import { dateTime } from "../lib/format";
import { platformName } from "./OnlineOrders";

const PROVIDER_INFO: Record<ChannelProvider, { name: string; help: string }> = {
  urbanpiper: {
    name: "UrbanPiper",
    help: "Relays Swiggy and Zomato orders. Find the API username and key in UrbanPiper Atlas → Settings → API access, and the store's location ref ID in Atlas → Locations.",
  },
  sandbox: {
    name: "Sandbox (test)",
    help: "Try online orders without a provider account: “Simulate order” on the Online orders page makes test orders. Nothing is sent anywhere.",
  },
};

const FIELD_LABEL: Record<string, string> = { username: "API username", apiKey: "API key" };

/** Settings → Online orders: connect the current store to Swiggy and Zomato through a provider. */
export function OnlineSettingsTab({ store }: { store: Store }) {
  const channels = useChannels(store.id);
  const providers = useQuery({ queryKey: ["channelProviders"], queryFn: () => api.channelProviders() });
  const [created, setCreated] = useState<ChannelConnection | null>(null);

  if (channels.data === null) return <div className="empty">Online orders are not enabled on this server.</div>;
  return (
    <section>
      <p className="muted">
        Connections for <span className="strong">{store.name}</span> (pick another store in the top bar). Once connected, list
        products under Online orders → Online menu.
      </p>
      <ErrorBanner error={channels.error ?? providers.error} />
      {created?.webhookToken && <WebhookBox conn={created} onDone={() => setCreated(null)} />}
      <div className="grid2 top">
        {providers.data?.providers.map((p) => (
          <ProviderPanel
            key={p}
            store={store}
            provider={p}
            platforms={providers.data.platforms}
            conn={channels.data?.find((c) => c.provider === p) ?? null}
            onSaved={(c) => c.webhookToken && setCreated(c)}
          />
        ))}
      </div>
    </section>
  );
}

function WebhookBox({ conn, onDone }: { conn: ChannelConnection; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="banner upgrade">
      <strong>Webhook URL for {PROVIDER_INFO[conn.provider].name}: copy it now</strong>
      <span>
        Paste it into the provider's webhook settings (order relay, order status and rider status). It holds a secret and
        is shown only this once; you can make a new one later.
      </span>
      <code className="mono webhook-url">{conn.webhookUrl}</code>
      <div className="row">
        <button
          className="primary"
          onClick={() => void navigator.clipboard.writeText(conn.webhookUrl).then(() => setCopied(true))}
        >
          {copied ? "Copied ✓" : "Copy"}
        </button>
        <button onClick={onDone}>Done</button>
      </div>
    </div>
  );
}

function ProviderPanel({
  store,
  provider,
  platforms,
  conn,
  onSaved,
}: {
  store: Store;
  provider: ChannelProvider;
  platforms: ChannelPlatform[];
  conn: ChannelConnection | null;
  onSaved: (c: ChannelConnection) => void;
}) {
  const qc = useQueryClient();
  const info = PROVIDER_INFO[provider] ?? { name: provider, help: "" };
  const [editing, setEditing] = useState(false);
  const [jobs, setJobs] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["channels", store.id] });
  const rotate = useMutation({
    mutationFn: () => api.saveChannel(store.id, provider, { platforms: conn!.platforms, locationRef: conn!.locationRef, enabled: conn!.enabled, rotateWebhookToken: true }),
    onSuccess: (c) => {
      refresh();
      onSaved(c);
    },
  });
  const disconnect = useMutation({ mutationFn: () => api.deleteChannel(store.id, provider), onSuccess: refresh });

  return (
    <div className="panel">
      <div className="row between">
        <h3>{info.name}</h3>
        {conn ? (
          <span className={`badge ${conn.enabled ? "ok" : ""}`}>{conn.enabled ? "Connected" : "Disabled"}</span>
        ) : (
          <span className="badge">Not connected</span>
        )}
      </div>
      <p className="muted small">{info.help}</p>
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
        </dl>
      )}
      <ErrorBanner error={rotate.error ?? disconnect.error} />
      <div className="row">
        <button className={conn ? "" : "primary"} onClick={() => setEditing(true)}>
          {conn ? "Edit" : "Connect"}
        </button>
        {conn && (
          <>
            <button onClick={() => setJobs(true)}>Activity</button>
            <button
              disabled={rotate.isPending}
              onClick={() => confirm("Make a new webhook URL? The old one stops working at once.") && rotate.mutate()}
            >
              New webhook URL
            </button>
            <button
              className="danger"
              disabled={disconnect.isPending}
              onClick={() => confirm(`Disconnect ${info.name}? Its online order history in this store is deleted.`) && disconnect.mutate()}
            >
              Disconnect
            </button>
          </>
        )}
      </div>
      {editing && (
        <ConnectionForm
          store={store}
          provider={provider}
          platforms={platforms}
          conn={conn}
          onClose={() => setEditing(false)}
          onSaved={(c) => {
            setEditing(false);
            refresh();
            onSaved(c);
          }}
        />
      )}
      {jobs && conn && <JobsModal store={store} provider={provider} onClose={() => setJobs(false)} />}
    </div>
  );
}

function ConnectionForm({
  store,
  provider,
  platforms,
  conn,
  onClose,
  onSaved,
}: {
  store: Store;
  provider: ChannelProvider;
  platforms: ChannelPlatform[];
  conn: ChannelConnection | null;
  onClose: () => void;
  onSaved: (c: ChannelConnection) => void;
}) {
  const fields = conn?.credentialFields ?? (provider === "urbanpiper" ? ["username", "apiKey"] : []);
  const [selected, setSelected] = useState<ChannelPlatform[]>(conn?.platforms ?? platforms);
  const [locationRef, setLocationRef] = useState(conn?.locationRef ?? "");
  const [enabled, setEnabled] = useState(conn?.enabled ?? true);
  const [creds, setCreds] = useState<Record<string, string>>({});
  const changingCreds = fields.some((f) => creds[f]?.trim());
  const m = useMutation({
    mutationFn: () =>
      api.saveChannel(store.id, provider, {
        platforms: selected,
        locationRef: locationRef.trim(),
        enabled,
        credentials: !conn || changingCreds ? Object.fromEntries(fields.map((f) => [f, creds[f]?.trim() ?? ""])) : undefined,
      }),
    onSuccess: onSaved,
  });
  const needsRef = provider === "urbanpiper";
  const ok = selected.length > 0 && (!needsRef || locationRef.trim()) && (conn || fields.every((f) => creds[f]?.trim()));

  return (
    <Modal
      title={`${conn ? "Edit" : "Connect"} ${PROVIDER_INFO[provider]?.name ?? provider}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!ok || m.isPending} onClick={() => m.mutate()}>
            Save
          </button>
        </>
      }
    >
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) m.mutate();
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
        {needsRef && (
          <label className="field span2">
            <span>Location ref ID (this store at {PROVIDER_INFO[provider].name})</span>
            <input value={locationRef} onChange={(e) => setLocationRef(e.target.value)} required autoFocus />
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
          <ErrorBanner error={m.error} />
        </div>
      </form>
    </Modal>
  );
}

const JOB_LABEL = { menu: "Menu update", stock: "Availability", store_status: "Store open/closed", order_status: "Order status" };

function JobsModal({ store, provider, onClose }: { store: Store; provider: ChannelProvider; onClose: () => void }) {
  const qc = useQueryClient();
  const jobs = useQuery({
    queryKey: ["channelJobs", store.id, provider],
    queryFn: () => api.channelJobs(store.id, provider),
    refetchInterval: 5000,
  });
  const retry = useMutation({
    mutationFn: () => api.retryChannelJobs(store.id, provider),
    onSuccess: () => {
      void jobs.refetch();
      void qc.invalidateQueries({ queryKey: ["channels", store.id] });
    },
  });
  const failed = jobs.data?.some((j) => j.status === "failed");
  return (
    <Modal
      title="Sync activity"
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
      <p className="muted">The last 50 calls to the provider. Failed calls are retried automatically with growing delays, up to 8 times.</p>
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
              <td>{dateTime(j.createdAt, store.timezone)}</td>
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
