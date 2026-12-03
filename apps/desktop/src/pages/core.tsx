import type { ReactElement } from "react";
import type { Permissions } from "../lib/session";
import { AuditPage } from "./Audit";
import { CoreReportsPage } from "./CoreReports";
import { CustomersPage } from "./Customers";
import { DashboardPage } from "./Dashboard";
import { MessagesPage } from "./Messages";
import { OffersPage } from "./Offers";
import { ShiftsPage } from "./Shifts";
import { SuppliersPage } from "./Suppliers";
import { VouchersPage } from "./Vouchers";

/** Core screens every business has, whatever modules are on, shown in the sidebar after the modules' pages. */
export interface CorePage {
  path: string;
  label: string;
  icon: string;
  element: ReactElement;
  show: (can: Permissions) => boolean;
}

export const CORE_PAGES: CorePage[] = [
  { path: "dashboard", label: "Dashboard", icon: "🏠", element: <DashboardPage />, show: (can) => can.manager },
  { path: "customers", label: "Customers", icon: "👥", element: <CustomersPage />, show: () => true },
  { path: "vouchers", label: "Vouchers", icon: "🎟️", element: <VouchersPage />, show: () => true },
  { path: "shifts", label: "Shift", icon: "💵", element: <ShiftsPage />, show: () => true },
  { path: "suppliers", label: "Suppliers", icon: "🚚", element: <SuppliersPage />, show: (can) => can.manager },
  { path: "sales-tax", label: "Sales & tax", icon: "📈", element: <CoreReportsPage />, show: (can) => can.manager },
  { path: "offers", label: "Offers", icon: "📣", element: <OffersPage />, show: (can) => can.admin },
  { path: "messages", label: "Messages", icon: "✉️", element: <MessagesPage />, show: (can) => can.admin },
  { path: "audit", label: "Audit log", icon: "🛡️", element: <AuditPage />, show: (can) => can.admin },
];

export const visibleCorePages = (can: Permissions) => CORE_PAGES.filter((p) => p.show(can));
