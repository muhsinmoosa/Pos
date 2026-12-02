import type { AppModule } from "../types";

/**
 * Restaurant ("hotel" in South Asian usage): tables and orders for waiters, bookings (reservations and waitlist), the
 * kitchen display (KOTs), the billing counter, Swiggy/Zomato orders, ingredient stock and the daily report. Screens in
 * ./screens. Menu and recipe editing is desktop-only.
 */
export const restaurantModule: AppModule = {
  id: "restaurant",
  name: "Restaurant",
  kind: "Restaurant / Hotel",
  blurb: "Restaurant, café, dhaba or hotel (eatery): tables, KOTs to the kitchen, billing, Swiggy/Zomato, recipe stock.",
  tabs: [
    { name: "tables", title: "Tables", icon: "▦", roles: ["manager", "waiter", "biller"] },
    { name: "orders", title: "Orders", icon: "≡", roles: ["manager", "waiter", "biller"] },
    // Reservations and the waitlist.
    { name: "reservations", title: "Bookings", icon: "☏", roles: ["manager", "waiter", "biller"] },
    // Swiggy/Zomato; hidden when the server has online ordering off (see ../availability.ts).
    { name: "online", title: "Online", icon: "⇅", roles: ["manager", "biller"] },
    { name: "kitchen", title: "Kitchen", icon: "♨", roles: ["manager", "kitchen"] },
    { name: "stock", title: "Stock", icon: "▤", roles: ["manager"] },
    { name: "restaurant-report", title: "Day report", icon: "◔", roles: ["manager"] },
  ],
};
