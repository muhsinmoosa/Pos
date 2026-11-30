import { app, BrowserWindow, ipcMain, Menu, shell, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import type { DesktopAuthParams, PrintOptions } from "./bridge";
import { refresh, signIn, signOut } from "./oauth";
import { printHtml } from "./print";

const devServerUrl = process.env.VITE_DEV_SERVER_URL;
const rendererIndex = path.join(__dirname, "../renderer/index.html");
let mainWindow: BrowserWindow | null = null;


function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: "#0f172a",
    show: false,
    title: "POS",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      // The sandboxed preload can't call app.getVersion(); pass it as an argument.
      additionalArguments: [`--pos-app-version=${app.getVersion()}`],
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("closed", () => (mainWindow = null));

  const wc = mainWindow.webContents;
  // Never open new windows or navigate away from the app; send web links to the system browser.
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  wc.on("will-navigate", (e, url) => {
    if (!isAppUrl(url)) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });

  if (devServerUrl) void mainWindow.loadURL(devServerUrl);
  else void mainWindow.loadFile(rendererIndex);
}

function isAppUrl(url: string) {
  if (devServerUrl) return url.startsWith(devServerUrl);
  return url.startsWith("file://");
}

/** Only our own renderer may call the bridge. */
function trusted(e: IpcMainInvokeEvent) {
  const url = e.senderFrame?.url ?? "";
  if (!isAppUrl(url)) throw new Error("Untrusted IPC sender");
}

function focusApp() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function registerIpc() {
  ipcMain.handle("auth:signIn", (e, p: DesktopAuthParams) => {
    trusted(e);
    if (
      !p ||
      ![p.authorizationEndpoint, p.tokenEndpoint, p.revocationEndpoint, p.endSessionEndpoint, p.clientId, p.redirectUri].every(isStr) ||
      !Array.isArray(p.scopes)
    ) {
      throw new Error("Invalid auth configuration");
    }
    return signIn(p, focusApp);
  });
  ipcMain.handle("auth:restore", (e) => {
    trusted(e);
    return refresh();
  });
  ipcMain.handle("auth:refresh", (e) => {
    trusted(e);
    return refresh();
  });
  ipcMain.handle("auth:signOut", (e, opts: { endSession?: boolean }) => {
    trusted(e);
    return signOut(!!opts?.endSession);
  });
  ipcMain.handle("print:receipt", (e, html: string, opts: PrintOptions) => {
    trusted(e);
    if (typeof html !== "string" || html.length > 2_000_000) throw new Error("Invalid receipt");
    return printHtml(mainWindow, html, opts ?? {});
  });
  ipcMain.handle("print:list", async (e) => {
    trusted(e);
    const printers = (await mainWindow?.webContents.getPrintersAsync()) ?? [];
    return printers.map((p) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: Boolean((p as unknown as { isDefault?: boolean }).isDefault),
    }));
  });
}

// One instance per till: a second launch focuses the first (also keeps the loopback port free).
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", focusApp);
  app.whenReady().then(() => {
    if (!devServerUrl && process.platform !== "darwin") Menu.setApplicationMenu(null);
    registerIpc();
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
