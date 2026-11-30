import { BrowserWindow } from "electron";
import type { PrintOptions } from "./bridge";

/** Prints self-contained receipt HTML through a hidden, script-less window. */
export async function printHtml(owner: BrowserWindow | null, html: string, opts: PrintOptions = {}) {
  const win = new BrowserWindow({
    show: false,
    parent: owner ?? undefined,
    width: 400,
    height: 800,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
    },
  });
  try {
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    return await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      win.webContents.print(
        {
          silent: opts.silent ?? true,
          printBackground: true,
          deviceName: opts.deviceName,
          margins: { marginType: "none" },
        },
        (ok, failureReason) => resolve(ok ? { ok } : { ok, error: failureReason || "Print failed" }),
      );
    });
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}
