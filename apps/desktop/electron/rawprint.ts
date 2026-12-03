import { execFile } from "node:child_process";
import net from "node:net";
import type { RawPrinter } from "./bridge";
import { printWindows } from "./winprint";

const hostRe = /^[a-zA-Z0-9.-]{1,253}$|^\[?[0-9a-fA-F:]{2,39}\]?$/;

/** Checks a printer target from the renderer before any bytes go out. */
export function validTarget(t: unknown): t is RawPrinter {
  if (!t || typeof t !== "object") return false;
  const p = t as Record<string, unknown>;
  if (p.kind === "network") {
    return typeof p.host === "string" && hostRe.test(p.host) && Number.isInteger(p.port) && (p.port as number) > 0 && (p.port as number) < 65536;
  }
  return p.kind === "system" && typeof p.name === "string" && /^[^\0\n]{1,200}$/.test(p.name);
}

/** Sends ESC/POS bytes to a network printer's raw port (JetDirect, usually 9100). */
function toNetwork(host: string, port: number, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: host.replace(/^\[|\]$/g, ""), port });
    const fail = (e: Error) => {
      sock.destroy();
      reject(e);
    };
    sock.setTimeout(8000, () => fail(new Error(`No answer from the printer at ${host}:${port}`)));
    sock.once("error", fail);
    sock.once("connect", () => sock.end(data, () => resolve()));
  });
}

/**
 * Sends bytes to a system printer without a driver's rendering: CUPS raw queues on Linux and macOS (lp -o raw), the
 * spooler's RAW data type on Windows (winprint.ts, only to printers in the installed list).
 */
function toSystem(name: string, data: Buffer, installed: () => Promise<string[]>): Promise<void> {
  if (process.platform === "win32") return printWindows(name, data, installed);
  return new Promise((resolve, reject) => {
    const child = execFile("lp", ["-d", name, "-o", "raw"], { timeout: 15000 }, (err, _out, stderr) =>
      err ? reject(new Error(stderr?.toString().trim() || err.message)) : resolve(),
    );
    child.stdin?.end(data);
  });
}

/** installed lists the system printers' names (checked before Windows printing). */
export async function printRaw(
  target: RawPrinter,
  bytes: number[],
  installed: () => Promise<string[]>,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const data = Buffer.from(bytes);
    if (target.kind === "network") await toNetwork(target.host, target.port, data);
    else await toSystem(target.name, data, installed);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
