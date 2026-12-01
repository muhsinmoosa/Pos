// The app's module registry: which modules exist, their tabs, and who sees them.
// Pure (no React Native imports), so it can be unit-tested with node. See README "Adding a module".
import { restaurantModule } from "./restaurant/module";
import { retailModule } from "./retail/module";
import type { AnyRole, AppModule, AppModuleId, TabDef } from "./types";

export type { AnyRole, AppModule, AppModuleId, TabDef } from "./types";

/** Always on: settings (stores, staff, modules, plan). */
export const coreModule: AppModule = {
  id: "core",
  name: "Core",
  tabs: [{ name: "settings", title: "Settings", icon: "⚙", roles: ["manager"] }],
};

/** Industry modules, in tab-bar order. Add a new module here (and its route files under app/(main)/). */
export const modules: readonly AppModule[] = [retailModule, restaurantModule];

/** Every module including core (core last, so Settings is the last tab). */
export const allModules: readonly AppModule[] = [...modules, coreModule];

export function findModule(id: AppModuleId): AppModule | undefined {
  return allModules.find((m) => m.id === id);
}

/** Every tab route the (main) layout must declare (hidden ones get href: null). */
export function allTabs(): { module: AppModule; tab: TabDef }[] {
  return allModules.flatMap((module) => module.tabs.map((tab) => ({ module, tab })));
}

const BUSINESS_ROLES: readonly AnyRole[] = ["owner", "admin"];

/** The caller's roles in a store: business role (owner/admin) if any, plus every store role. */
export function rolesOf(store: { roles?: readonly string[] } | null, business: { role?: string } | null): AnyRole[] {
  const out = new Set<AnyRole>(store?.roles ?? []);
  if (business?.role) out.add(business.role);
  return [...out];
}

export const isBusinessAdmin = (roles: readonly AnyRole[]) => roles.some((r) => BUSINESS_ROLES.includes(r));

/** True when someone with these roles may see the tab (roles are a union: any match wins). */
export function canSeeTab(tab: TabDef, roles: readonly AnyRole[]): boolean {
  return isBusinessAdmin(roles) || roles.some((r) => tab.roles.includes(r));
}

/** Is a module on for this business? Core always is. */
export function isEnabled(id: AppModuleId, enabled: readonly string[]): boolean {
  return id === "core" || enabled.includes(id);
}

/**
 * The tabs to show, in order: modules that are on for the business and tabs the user's roles allow.
 * `unavailable`: tab names the server turned out not to offer (e.g. "online" when online ordering is off there).
 */
export function visibleTabs(
  enabled: readonly string[],
  roles: readonly AnyRole[],
  unavailable: ReadonlySet<string> = new Set(),
): TabDef[] {
  return allModules
    .filter((m) => isEnabled(m.id, enabled))
    .flatMap((m) => m.tabs.filter((t) => canSeeTab(t, roles) && !unavailable.has(t.name)));
}

/** Route names of tabs that must be hidden (href: null). */
export function hiddenTabNames(
  enabled: readonly string[],
  roles: readonly AnyRole[],
  unavailable: ReadonlySet<string> = new Set(),
): Set<string> {
  const shown = new Set(visibleTabs(enabled, roles, unavailable).map((t) => t.name));
  return new Set(allTabs().map((x) => x.tab.name).filter((n) => !shown.has(n)));
}

/** Does the user see any tab of this module (e.g. to start module background work)? */
export function usesModule(id: AppModuleId, enabled: readonly string[], roles: readonly AnyRole[]): boolean {
  const m = findModule(id);
  return !!m && isEnabled(id, enabled) && m.tabs.some((t) => canSeeTab(t, roles));
}

/** Role checks inside screens, e.g. hasRole(roles, "manager") for refunds. Business admins pass every check. */
export function hasRole(roles: readonly AnyRole[], ...any: AnyRole[]): boolean {
  return isBusinessAdmin(roles) || roles.some((r) => any.includes(r));
}
