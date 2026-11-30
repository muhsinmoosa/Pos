/// <reference types="vite/client" />
import type { PosBridge } from "../electron/bridge";

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
}

declare global {
  interface Window {
    /** Present only inside the Electron app (see electron/preload.ts). */
    pos?: PosBridge;
  }
}
export {};
