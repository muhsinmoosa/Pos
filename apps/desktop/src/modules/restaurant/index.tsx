import type { AppModule } from "../types";
import { CentralKitchenPage } from "./CentralKitchen";
import { RestaurantChainTab } from "./Chain";
import { FloorPage } from "./Floor";
import { KitchenPage } from "./Kitchen";
import { MenuPage } from "./Menu";
import { OnlineOrdersPage } from "./OnlineOrders";
import { OnlineSettingsPage } from "./OnlineSettings";
import { OrderScreenPage } from "./OrderScreen";
import { OrdersPage } from "./Orders";
import { RestaurantOutboxStatus, restaurantOutboxWarning } from "./outbox";
import { PurchasingPage } from "./Purchasing";
import { RestaurantReportsPage } from "./Reports";
import { ReservationsPage } from "./Reservations";
import { RestaurantSettingsPage } from "./Settings";
import { StockPage } from "./Stock";

/**
 * Restaurant ("hotel" in South Asian usage): tables, orders and KOTs, kitchen display, bills, Swiggy/Zomato orders,
 * menu with recipes and ingredient stock. A location is an "outlet". Pages live under /restaurant/….
 */
export const restaurantModule: AppModule = {
  id: "restaurant",
  name: "Restaurant",
  location: { one: "outlet", many: "outlets" },
  pages: [
    { path: "restaurant/floor", element: <FloorPage />, nav: { label: "Floor", icon: "🍽️" }, roles: ["waiter", "biller"] },
    { path: "restaurant/orders", element: <OrdersPage />, nav: { label: "Orders", icon: "🧾" }, roles: ["waiter", "biller"] },
    { path: "restaurant/order/:oid", element: <OrderScreenPage />, roles: ["waiter", "biller"] },
    { path: "restaurant/reservations", element: <ReservationsPage />, nav: { label: "Reservations", icon: "📅" }, roles: ["waiter", "biller"] },
    { path: "restaurant/kitchen", element: <KitchenPage />, nav: { label: "Kitchen display", icon: "👨‍🍳" }, roles: ["kitchen"] },
    { path: "restaurant/online", element: <OnlineOrdersPage />, nav: { label: "Online orders", icon: "🛵" }, roles: ["waiter", "biller"] },
    { path: "restaurant/menu", element: <MenuPage />, nav: { label: "Menu & recipes", icon: "📖" }, adminOnly: true },
    { path: "restaurant/stock", element: <StockPage />, nav: { label: "Stock", icon: "🥫" } },
    { path: "restaurant/purchasing", element: <PurchasingPage />, nav: { label: "Purchasing", icon: "🚚" } },
    { path: "restaurant/central-kitchen", element: <CentralKitchenPage />, nav: { label: "Central kitchen", icon: "🏭" } },
    { path: "restaurant/reports", element: <RestaurantReportsPage />, nav: { label: "Reports", icon: "📊" } },
    { path: "restaurant/settings", element: <RestaurantSettingsPage />, nav: { label: "Outlet settings", icon: "⚙️" } },
    { path: "restaurant/online-settings", element: <OnlineSettingsPage />, nav: { label: "Online settings", icon: "🔌" } },
  ],
  settings: { path: "restaurant-chain", label: "Restaurant chain", element: <RestaurantChainTab /> },
  TopbarStatus: RestaurantOutboxStatus,
  signOutWarning: restaurantOutboxWarning,
  onboarding: {
    title: "Restaurant / Hotel",
    icon: "🍛",
    blurb: "Tables and KOTs, kitchen display, bills with GST, recipes and ingredient stock, Swiggy and Zomato orders.",
  },
};
