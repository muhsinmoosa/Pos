import type { Business } from "@pos/api-client";
import { ApiError } from "@pos/api-client";
import { errorMessage, isPlanLimit, planLimitText } from "../lib/api";

export function ErrorBanner({ error }: { error: unknown }) {
  if (!error) return null;
  if (isPlanLimit(error)) return <UpgradeNotice limit={error.body.limit} max={error.body.max} />;
  return <div className="banner error">{errorMessage(error)}</div>;
}

export function UpgradeNotice({ limit, max }: { limit?: string; max?: number }) {
  return (
    <div className="banner upgrade">
      <strong>Upgrade to Pro</strong>
      <span>{planLimitText(limit, max)}</span>
      <span className="muted">Online upgrades are coming soon — contact us to switch your business to Pro.</span>
    </div>
  );
}

/** "Active products 37 / 100" — shown on limited plans; turns amber near and red at the limit. */
export function UsageBadge({ business, kind }: { business: Business; kind: "stores" | "products" }) {
  const used = kind === "stores" ? business.usage.stores : business.usage.activeProducts;
  const max = kind === "stores" ? business.limits.maxStores : business.limits.maxActiveProducts;
  const label = kind === "stores" ? "Stores" : "Active products";
  if (max == null)
    return (
      <span className="badge">
        {label} {used} · {business.limits.name}
      </span>
    );
  const level = used >= max ? "danger" : used >= max * 0.8 ? "warn" : "";
  return (
    <span className={`badge ${level}`} title={`${business.limits.name} plan`}>
      {label} {used} / {max}
    </span>
  );
}

export const isApiStatus = (e: unknown, status: number) => e instanceof ApiError && e.status === status;
