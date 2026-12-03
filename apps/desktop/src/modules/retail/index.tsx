import type { AppModule } from "../types";
import { InventoryPage } from "./Inventory";
import { OutboxStatus, outboxSignOutWarning } from "./OutboxStatus";
import { ProductsPage } from "./Products";
import { PromotionsPage, StorePromotionsPage } from "./Promotions";
import { PurchasingPage } from "./Purchasing";
import { RegisterPage } from "./Register";
import { ReportsPage } from "./Reports";
import { RetailSettingsTab } from "./RetailSettings";
import { SalesPage } from "./Sales";
import { StockCountsPage } from "./StockCounts";
import { TransfersPage } from "./Transfers";

/** Retail: supermarkets, groceries and shops. Paths stay at the root (/register…) as before modules existed. */
export const retailModule: AppModule = {
  id: "retail",
  name: "Retail",
  location: { one: "store", many: "stores" },
  pages: [
    { path: "register", element: <RegisterPage />, nav: { label: "Register", icon: "🛒" }, roles: ["cashier"] },
    { path: "sales", element: <SalesPage />, nav: { label: "Sales", icon: "🧾" }, roles: ["cashier"] },
    { path: "inventory", element: <InventoryPage />, nav: { label: "Inventory", icon: "📦" } },
    { path: "stock-counts", element: <StockCountsPage />, nav: { label: "Stock counts", icon: "📋" }, roles: ["cashier"] },
    { path: "transfers", element: <TransfersPage />, nav: { label: "Transfers", icon: "🚚" } },
    { path: "purchasing", element: <PurchasingPage />, nav: { label: "Purchasing", icon: "📥" } },
    { path: "reports", element: <ReportsPage />, nav: { label: "Reports", icon: "📊" } },
    { path: "products", element: <ProductsPage />, nav: { label: "Products", icon: "🏷️" }, adminOnly: true },
    { path: "promotions", element: <PromotionsPage />, nav: { label: "Promotions", icon: "🎁" }, adminOnly: true },
    { path: "store-promotions", element: <StorePromotionsPage />, nav: { label: "Store promotions", icon: "🏷" } },
  ],
  settings: { path: "retail", label: "Retail", element: <RetailSettingsTab /> },
  onboarding: {
    title: "Shop / Supermarket",
    icon: "🛒",
    blurb: "Barcode till that works offline, products and stock, receipts, refunds and daily sales reports.",
  },
  TopbarStatus: OutboxStatus,
  signOutWarning: outboxSignOutWarning,
};
