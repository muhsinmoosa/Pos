import type { StoreRole } from "@pos/api-client";
import type { ComponentType, ReactElement } from "react";

/**
 * Who may open a page of a module (only when the module is on for the current business):
 * - business owners/admins: every page;
 * - store managers: every page that isn't `adminOnly`;
 * - other store roles: pages that list one of their roles in `roles`.
 */
export interface Access {
  /** Store roles (besides managers) that see it, e.g. ["cashier"]. Empty/omitted = managers and admins only. */
  roles?: StoreRole[];
  /** Business-level screens (catalog, rates): owners/admins only. */
  adminOnly?: boolean;
}

export interface ModulePage extends Access {
  /** Route path under the app root without a leading slash, e.g. "register" or "hotel/front-desk". May contain "/*". */
  path: string;
  element: ReactElement;
  /** Shown in the sidebar when set. Pages without nav (details) are still guarded by the same access. */
  nav?: { label: string; icon: string };
}

export interface AppModule {
  /** Server module id (business.modules). */
  id: string;
  name: string;
  /** What a location is called in this module ("store", "property"). The shell uses it when all modules agree. */
  location?: { one: string; many: string };
  pages: ModulePage[];
  /** Extra tab in Settings (owners/admins) while the module is on. */
  settings?: { path: string; label: string; element: ReactElement };
  /** Choice card in onboarding and the Modules settings tab. */
  onboarding?: { title: string; icon: string; blurb: string };
  /** Small status widget for the top bar (e.g. offline sales waiting to sync). */
  TopbarStatus?: ComponentType;
  /** Before sign-out: a warning to confirm (e.g. unsynced sales), or null. Returning a warning also keeps offline data. */
  signOutWarning?: () => string | null;
}
