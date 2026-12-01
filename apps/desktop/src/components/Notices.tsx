import type { Business, LimitKey } from "@pos/api-client";
import { ApiError } from "@pos/api-client";
import { errorMessage, isPlanLimit, planLimitText } from "../lib/api";
import { limitName, useModuleCatalog } from "../lib/moduleCatalog";

export function ErrorBanner({ error }: { error: unknown }) {
  if (!error) return null;
  if (isPlanLimit(error)) return <UpgradeNotice limit={error.body.limit} max={error.body.max} />;
  return <div className="banner error">{errorMessage(error)}</div>;
}

export function UpgradeNotice({ limit, max }: { limit?: string; max?: number }) {
  useModuleCatalog(); // re-render with the server's limit names once loaded
  return (
    <div className="banner upgrade">
      <strong>Upgrade to Pro</strong>
      <span>{planLimitText(limit, max)}</span>
      <span className="muted">Online upgrades are coming soon — contact us to switch your business to Pro.</span>
    </div>
  );
}

const planName = (b: Business) => (b.plan === "pro" ? "Pro" : b.plan === "free" ? "Free" : b.plan);

/** Usage of one plan limit: used, max (null = unlimited) and whether the limit is reached. */
export function limitUsage(business: Business, key: LimitKey) {
  const used = business.usage?.[key] ?? 0;
  const max = business.limits?.[key] ?? null;
  return { used, max, atLimit: max != null && used >= max };
}

/** "Active menu items 7 / 100" — any plan limit; turns amber near and red at the limit. */
export function UsageBadge({ business, limit }: { business: Business; limit: LimitKey }) {
  const mods = useModuleCatalog();
  const { used, max } = limitUsage(business, limit);
  const label = limitName(limit, mods);
  if (max == null)
    return (
      <span className="badge">
        {label} {used} · {planName(business)}
      </span>
    );
  const level = used >= max ? "danger" : used >= max * 0.8 ? "warn" : "";
  return (
    <span className={`badge ${level}`} title={`${planName(business)} plan`}>
      {label} {used} / {max}
    </span>
  );
}

/** Shows the upgrade notice when a limit is reached (before the user hits a 402). */
export function LimitNotice({ business, limit }: { business: Business; limit: LimitKey }) {
  const { max, atLimit } = limitUsage(business, limit);
  return atLimit ? <UpgradeNotice limit={limit} max={max ?? undefined} /> : null;
}

export const isApiStatus = (e: unknown, status: number) => e instanceof ApiError && e.status === status;
