import { app, BrowserWindow, ipcMain, Menu, screen, session, shell, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import type { DesktopAuthParams, PrintOptions } from "./bridge";
import { refresh, signIn, signOut } from "./oauth";
import { printHtml } from "./print";
import { printRaw, validTarget } from "./rawprint";

const devServerUrl = process.env.VITE_DEV_SERVER_URL;
const rendererIndex = path.join(__dirname, "../renderer/index.html");
let mainWindow: BrowserWindow | null = null;
let displayWindow: BrowserWindow | null = null;
let displayState: unknown = null;
// Serial port for the scale: chosen in the app's device settings, handed to Web Serial's requestPort.
let serialPortId = "";
let serialPorts: { portId: string; portName: string; displayName?: string }[] = [];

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
  mainWindow.on("closed", () => {
    mainWindow = null;
    displayWindow?.close();
  });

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

/** The customer display: a frameless window, full screen on a second monitor when there is one. */
function openDisplay() {
  if (displayWindow) {
    displayWindow.showInactive();
    return;
  }
  const primary = screen.getPrimaryDisplay();
  const other = screen.getAllDisplays().find((d) => d.id !== primary.id);
  const area = (other ?? primary).workArea;
  displayWindow = new BrowserWindow({
    x: area.x,
    y: area.y,
    width: other ? area.width : 1024,
    height: other ? area.height : 600,
    fullscreen: !!other,
    frame: !other ? true : false,
    title: "Customer display",
    backgroundColor: "#0f172a",
    focusable: !other,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  displayWindow.on("closed", () => (displayWindow = null));
  displayWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  displayWindow.webContents.on("will-navigate", (e) => e.preventDefault());
  displayWindow.webContents.on("did-finish-load", () => displayWindow?.webContents.send("display:state", displayState));
  if (devServerUrl) void displayWindow.loadURL(devServerUrl + "#/customer-display");
  else void displayWindow.loadFile(rendererIndex, { hash: "/customer-display" });
}

/** Lets the page use Web Serial for the scale, with the port picked in the app (no chooser UI). */
function setUpSerial() {
  const ses = session.defaultSession;
  ses.on("select-serial-port", (event, portList, _wc, callback) => {
    event.preventDefault();
    serialPorts = portList;
    const chosen = portList.find((p) => p.portId === serialPortId) ?? (portList.length === 1 ? portList[0] : undefined);
    callback(chosen?.portId ?? "");
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => permission !== "serial" || isAppUrl(origin + "/"));
  ses.setDevicePermissionHandler((d) => d.deviceType === "serial" && isAppUrl(d.origin + "/"));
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
  ipcMain.handle("print:raw", (e, target: unknown, bytes: unknown) => {
    trusted(e);
    if (!validTarget(target)) throw new Error("Invalid printer");
    if (!Array.isArray(bytes) || bytes.length > 1_000_000 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b < 256)) {
      throw new Error("Invalid print data");
    }
    return printRaw(target, bytes as number[], async () => ((await mainWindow?.webContents.getPrintersAsync()) ?? []).map((p) => p.name));
  });
  ipcMain.handle("display:open", (e) => {
    trusted(e);
    openDisplay();
  });
  ipcMain.handle("display:close", (e) => {
    trusted(e);
    displayWindow?.close();
  });
  ipcMain.handle("display:update", (e, state: unknown) => {
    trusted(e);
    if (JSON.stringify(state ?? null).length > 200_000) throw new Error("Display state too large");
    displayState = state;
    displayWindow?.webContents.send("display:state", state);
  });
  ipcMain.handle("serial:list", (e) => {
    trusted(e);
    return serialPorts.map((p) => ({ portId: p.portId, name: p.displayName || p.portName }));
  });
  ipcMain.handle("serial:set", (e, portId: unknown) => {
    trusted(e);
    if (typeof portId !== "string" || portId.length > 200) throw new Error("Invalid port");
    serialPortId = portId;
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
    setUpSerial();
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
