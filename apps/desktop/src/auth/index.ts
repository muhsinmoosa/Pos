import { electronAuth } from "./electron";
import type { AuthProvider } from "./types";
import { webAuth } from "./web";

export type { AuthProvider, AuthSession } from "./types";

export const isElectron = typeof window !== "undefined" && !!window.pos;

/** The auth implementation for this runtime. */
export const auth: AuthProvider = window.pos ? electronAuth(window.pos) : webAuth();
