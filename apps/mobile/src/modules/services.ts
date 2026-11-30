// Background work a module needs while the app runs (kept out of registry.ts so the registry stays pure).
import { startOutboxWorker } from "./retail/outbox";

const services: Record<string, () => void> = {
  // Offline sales queue: started even if retail is off now, so queued sales still reach the server.
  retail: startOutboxWorker,
};

/** Called once the user is signed in. Each start function must be idempotent. */
export function startModuleServices() {
  for (const start of Object.values(services)) start();
}
