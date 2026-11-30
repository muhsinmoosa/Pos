import http from "node:http";

const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;height:100vh;margin:0}
.card{background:#1e293b;padding:32px 40px;border-radius:12px;text-align:center;max-width:420px}h1{font-size:20px;margin:0 0 8px}</style>
</head><body><div class="card"><h1>${title}</h1><p>${body}</p></div></body></html>`;

/**
 * One-shot loopback HTTP server (RFC 8252 §7.3). Resolves with the query of the first request to `path`,
 * then closes. Binds to 127.0.0.1 only.
 */
export function waitForLoopback(
  redirectUri: string,
  opts: {
    timeoutMs: number;
    onListening?: () => void;
    successTitle: string;
    successBody: string;
    signal?: AbortSignal;
  },
): Promise<URLSearchParams> {
  const url = new URL(redirectUri);
  if (url.protocol !== "http:" || (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]" && url.hostname !== "localhost")) {
    return Promise.reject(new Error(`Redirect URI must be a loopback http URL, got ${redirectUri}`));
  }
  const port = Number(url.port || 80);
  return new Promise((resolve, reject) => {
    let done = false;
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (reqUrl.pathname !== url.pathname) {
        res.writeHead(404, { "Content-Type": "text/plain", Connection: "close" }).end("Not found");
        return;
      }
      const params = reqUrl.searchParams;
      const failed = params.has("error");
      res
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        .end(
          failed
            ? page("Sign-in failed", "You can close this tab and try again in the POS app.")
            : page(opts.successTitle, opts.successBody),
        );
      finish(() => resolve(params));
    });
    const timer = setTimeout(() => finish(() => reject(new Error("Timed out waiting for the browser."))), opts.timeoutMs);
    function finish(cb: () => void) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      // Settle only once the port is released, so a new listener can bind right after.
      server.close(() => cb());
      server.closeAllConnections?.();
    }
    function onAbort() {
      finish(() => reject(new Error("Cancelled")));
    }
    opts.signal?.addEventListener("abort", onAbort);
    server.on("error", (err: NodeJS.ErrnoException) =>
      finish(() =>
        reject(
          err.code === "EADDRINUSE"
            ? new Error(`Port ${port} is in use. Close other sign-in attempts or apps using it and try again.`)
            : err,
        ),
      ),
    );
    server.listen(port, "127.0.0.1", () => opts.onListening?.());
  });
}
