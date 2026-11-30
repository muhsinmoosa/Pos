import type { AppModule } from "../types";
import { FrontDeskPage } from "./FrontDesk";
import { GuestsPage } from "./Guests";
import { HousekeepingPage } from "./Housekeeping";
import { HotelReportPage } from "./Report";
import { ReservationsPage } from "./Reservations";
import { RoomTypesPanel, RoomsPage } from "./Rooms";

/** Hotel ERP: a store is a "property". Pages live under /hotel/…. */
export const hotelModule: AppModule = {
  id: "hotel",
  name: "Hotel",
  location: { one: "property", many: "properties" },
  pages: [
    { path: "hotel/front-desk", element: <FrontDeskPage />, nav: { label: "Front desk", icon: "🛎️" }, roles: ["receptionist"] },
    { path: "hotel/reservations", element: <ReservationsPage />, nav: { label: "Reservations", icon: "📅" }, roles: ["receptionist"] },
    { path: "hotel/guests", element: <GuestsPage />, nav: { label: "Guests", icon: "🧑‍🤝‍🧑" }, roles: ["receptionist"] },
    {
      path: "hotel/housekeeping",
      element: <HousekeepingPage />,
      nav: { label: "Housekeeping", icon: "🧹" },
      roles: ["receptionist", "housekeeper"],
    },
    { path: "hotel/rooms", element: <RoomsPage />, nav: { label: "Rooms & rates", icon: "🛏️" } },
    { path: "hotel/report", element: <HotelReportPage />, nav: { label: "Night audit", icon: "🌙" } },
  ],
  settings: { path: "hotel", label: "Hotel", element: <RoomTypesPanel /> },
  onboarding: {
    title: "Hotel",
    icon: "🏨",
    blurb: "Rooms and rates, reservations, check-in/out, guest bills, housekeeping and night audit.",
  },
};
