import type { AppModule } from "../types";
import { InventoryPage } from "./Inventory";
import { OutboxStatus, outboxSignOutWarning } from "./OutboxStatus";
import { ProductsPage } from "./Products";
import { RegisterPage } from "./Register";
import { ReportsPage } from "./Reports";
import { SalesPage } from "./Sales";

/** Retail: supermarkets, groceries and shops. Paths stay at the root (/register…) as before modules existed. */
export const retailModule: AppModule = {
  id: "retail",
  name: "Retail",
  location: { one: "store", many: "stores" },
  pages: [
    { path: "register", element: <RegisterPage />, nav: { label: "Register", icon: "🛒" }, roles: ["cashier"] },
    { path: "sales", element: <SalesPage />, nav: { label: "Sales", icon: "🧾" }, roles: ["cashier"] },
    { path: "inventory", element: <InventoryPage />, nav: { label: "Inventory", icon: "📦" } },
    { path: "reports", element: <ReportsPage />, nav: { label: "Reports", icon: "📊" } },
    { path: "products", element: <ProductsPage />, nav: { label: "Products", icon: "🏷️" }, adminOnly: true },
  ],
  onboarding: {
    title: "Shop / Supermarket",
    icon: "🛒",
    blurb: "Barcode till that works offline, products and stock, receipts, refunds and daily sales reports.",
  },
  TopbarStatus: OutboxStatus,
  signOutWarning: outboxSignOutWarning,
};
