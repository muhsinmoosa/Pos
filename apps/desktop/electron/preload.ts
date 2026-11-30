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
};

contextBridge.exposeInMainWorld("pos", bridge);
