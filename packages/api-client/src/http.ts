import type { ApiErrorBody } from "./types";

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: ApiErrorBody,
  ) {
    super(body.message || body.error);
    this.name = "ApiError";
  }
  get isPlanLimit() {
    return this.body.error === "plan_limit";
  }
  get isUnauthorized() {
    return this.status === 401;
  }
}

export interface ClientOptions {
  baseUrl: string;
  /** Returns the current OAuth access token (Hydra), or null when signed out. */
  getAccessToken: () => Promise<string | null> | string | null;
  /** Called on 401 so the app can refresh the token or send the user to sign in. Return true to retry once. */
  onUnauthorized?: () => Promise<boolean>;
  fetch?: typeof fetch;
  /** Abort a request after this long (default 15 s), so a bad connection can't hang the till. */
  timeoutMs?: number;
}

export type Query = Record<string, string | number | boolean | undefined | null>;

export function qs(q?: Query): string {
  if (!q) return "";
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** Sends one API request: auth header, timeout, JSON in and out, ApiError on non-2xx. */
export type Requester = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export function makeRequester(opts: ClientOptions): Requester {
  const f = opts.fetch ?? fetch.bind(globalThis);
  const request = async <T>(method: string, path: string, body?: unknown, retried = false): Promise<T> => {
    const token = await opts.getAccessToken();
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000);
    let res: Response;
    try {
      res = await f(opts.baseUrl.replace(/\/$/, "") + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401 && !retried && opts.onUnauthorized && (await opts.onUnauthorized())) {
      return request<T>(method, path, body, true);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      // Not JSON (e.g. a proxy's HTML 502 page): keep the status.
      throw new ApiError(res.status, { error: "internal", message: `HTTP ${res.status}` });
    }
    if (!res.ok) {
      const b = data as ApiErrorBody | undefined;
      throw new ApiError(res.status, b && typeof b.error === "string" ? b : { error: "internal" });
    }
    return data as T;
  };
  return (method, path, body) => request(method, path, body);
}
