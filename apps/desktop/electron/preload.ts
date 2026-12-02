import { contextBridge, ipcRenderer } from "electron";
import type { PosBridge } from "./bridge";

// Keep this surface minimal: each method maps to one vetted IPC channel in main.ts.
const bridge: PosBridge = {
  platform: process.platform,
  appVersion: process.argv.find((a) => a.startsWith("--pos-app-version="))?.split("=")[1] ?? "",
  signIn: (params) => ipcRenderer.invoke("auth:signIn", params),
  restoreSession: () => ipcRenderer.invoke("auth:restore"),
  refresh: () => ipcRenderer.invoke("auth:refresh"),
  signOut: (opts) => ipcRenderer.invoke("auth:signOut", opts ?? {}),
  printReceipt: (html, opts) => ipcRenderer.invoke("print:receipt", html, opts ?? {}),
  listPrinters: () => ipcRenderer.invoke("print:list"),
  printRaw: (target, bytes) => ipcRenderer.invoke("print:raw", target, bytes),
  openCustomerDisplay: () => ipcRenderer.invoke("display:open"),
  closeCustomerDisplay: () => ipcRenderer.invoke("display:close"),
  updateCustomerDisplay: (state) => ipcRenderer.invoke("display:update", state),
  onCustomerDisplay: (cb) => {
    const listener = (_e: unknown, state: unknown) => cb(state);
    ipcRenderer.on("display:state", listener);
    return () => ipcRenderer.removeListener("display:state", listener);
  },
  listSerialPorts: () => ipcRenderer.invoke("serial:list"),
  setSerialPort: (portId) => ipcRenderer.invoke("serial:set", portId),
};

contextBridge.exposeInMainWorld("pos", bridge);
