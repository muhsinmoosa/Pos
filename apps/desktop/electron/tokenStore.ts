import { app, safeStorage } from "electron";
import { promises as fs } from "node:fs";
import path from "node:path";

/** What we persist (encrypted with the OS keychain via safeStorage). */
export interface StoredSession {
  refreshToken: string;
  idToken?: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  endSessionEndpoint: string;
  clientId: string;
  redirectUri: string;
}

const file = () => path.join(app.getPath("userData"), "session.bin");

let memory: StoredSession | null = null;

export async function saveSession(s: StoredSession): Promise<void> {
  memory = s;
  if (!safeStorage.isEncryptionAvailable()) {
    // No OS keychain (e.g. Linux without a secret service): keep the session in memory only.
    return;
  }
  const enc = safeStorage.encryptString(JSON.stringify(s));
  await fs.mkdir(path.dirname(file()), { recursive: true });
  await fs.writeFile(file(), enc, { mode: 0o600 });
}

export async function loadSession(): Promise<StoredSession | null> {
  if (memory) return memory;
  if (!safeStorage.isEncryptionAvailable()) return null;
  try {
    const buf = await fs.readFile(file());
    memory = JSON.parse(safeStorage.decryptString(buf)) as StoredSession;
    return memory;
  } catch {
    return null;
  }
}

export async function clearSession(): Promise<void> {
  memory = null;
  await fs.rm(file(), { force: true });
}
