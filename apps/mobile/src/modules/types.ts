// Shapes of the app's module registry. Pure TypeScript (no React Native imports) so the registry can be
// unit-tested with plain node.

/** "core" is always on; other ids match the server's module ids (Business.modules). */
export type AppModuleId = "core" | "retail" | "restaurant" | (string & {});

/** Business roles (owner/admin) see every tab of an enabled module; these are store roles. */
export type AnyRole = "owner" | "admin" | "manager" | "cashier" | "waiter" | "kitchen" | "biller" | (string & {});

export interface TabDef {
  /**
   * The route name under app/(main)/ — a file (`register.tsx`) or a folder with its own _layout (`sales/`).
   * Must be unique across all modules.
   */
  name: string;
  title: string;
  /** A single glyph shown as the tab icon. */
  icon: string;
  /** Store roles that see this tab. Business owners/admins always see it (when the module is on). */
  roles: readonly AnyRole[];
  /** The route renders its own header (a folder with a Stack). */
  ownHeader?: boolean;
}

export interface AppModule {
  id: AppModuleId;
  /** Short label for the module (Settings → Modules, onboarding). */
  name: string;
  /** What onboarding calls it ("Shop", "Restaurant / Hotel"). Core has none. */
  kind?: string;
  /** One line for onboarding. */
  blurb?: string;
  /** In tab-bar order. */
  tabs: readonly TabDef[];
}
