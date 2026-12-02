import type { AppModule } from "../types";

/**
 * Retail: register (till), sales, refunds and exchanges, catalog, stock (expiry, counts, transfers in, receiving goods,
 * reorder), daily report. Screens in ./screens.
 */
export const retailModule: AppModule = {
  id: "retail",
  name: "Retail",
  kind: "Shop",
  blurb: "Supermarket, grocery or any shop: till, barcode scanning, stock.",
  tabs: [
    { name: "register", title: "Register", icon: "⊞", roles: ["manager", "cashier"] },
    { name: "sales", title: "Sales", icon: "≡", roles: ["manager", "cashier"], ownHeader: true },
    // The catalog is business-wide: only owners/admins manage it (can_manage_catalog).
    { name: "products", title: "Products", icon: "▤", roles: [], ownHeader: true },
    { name: "inventory", title: "Inventory", icon: "▦", roles: ["manager"], ownHeader: true },
    { name: "reports", title: "Reports", icon: "◔", roles: ["manager"] },
  ],
};
