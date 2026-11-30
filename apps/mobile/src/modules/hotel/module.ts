import type { AppModule } from "../types";

/** Hotel (mobile subset): front desk, housekeeping, report + night audit, rooms. Screens in ./screens. */
export const hotelModule: AppModule = {
  id: "hotel",
  name: "Hotel",
  kind: "Hotel",
  blurb: "Rooms, reservations, check-in/out, folios, housekeeping.",
  tabs: [
    { name: "frontdesk", title: "Front desk", icon: "⌂", roles: ["manager", "receptionist"], ownHeader: true },
    { name: "housekeeping", title: "Housekeeping", icon: "✓", roles: ["manager", "receptionist", "housekeeper"] },
    // Report, night audit, rooms & room types.
    { name: "hotel", title: "Hotel", icon: "◔", roles: ["manager"], ownHeader: true },
  ],
};
