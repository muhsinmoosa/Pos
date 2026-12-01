import type { Permissions } from "../lib/session";
import { restaurantModule } from "./restaurant";
import { retailModule } from "./retail";
import type { Access, AppModule, ModulePage } from "./types";

/**
 * Every industry module this app knows, in sidebar order. Adding one (e.g. clothing) = a folder under src/modules/
 * exporting an AppModule + one line here. The shell (App, Layout, Settings, Onboarding) only reads this list.
 */
export const MODULES: AppModule[] = [retailModule, restaurantModule];

export const moduleById = (id: string) => MODULES.find((m) => m.id === id);

/** App modules turned on for a business (server ids the app doesn't know are skipped). */
export const activeModules = (enabled: readonly string[]): AppModule[] => MODULES.filter((m) => enabled.includes(m.id));

/** Role rules: owners/admins everything; managers all but adminOnly; other roles where listed (union of roles). */
export function canAccess(a: Access, can: Permissions): boolean {
  if (can.admin) return true;
  if (a.adminOnly) return false;
  if (can.manager) return true;
  return (a.roles ?? []).some((r) => can.roles.has(r));
}

export interface VisiblePage extends ModulePage {
  module: AppModule;
}

/** Pages of the turned-on modules that the user's roles allow, in registry order. */
export function visiblePages(enabled: readonly string[], can: Permissions): VisiblePage[] {
  return activeModules(enabled).flatMap((m) => m.pages.filter((p) => canAccess(p, can)).map((p) => ({ ...p, module: m })));
}

/** "store"/"outlet" when every turned-on module agrees, else "location". */
export function locationWord(enabled: readonly string[], plural = false): string {
  const words = new Set(activeModules(enabled).map((m) => (plural ? m.location?.many : m.location?.one) ?? ""));
  const [only] = [...words];
  return words.size === 1 && only ? only : plural ? "locations" : "location";
}

export const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
