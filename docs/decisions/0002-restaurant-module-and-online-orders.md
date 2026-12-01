# 0002: "Hotel" is a restaurant; online orders live in the restaurant module

Status: accepted, 2026-12-01

## Context

* The first version of the second module was a lodging hotel (rooms, reservations, housekeeping). The product
  owner meant **hotel in the South Asian sense: a restaurant**, so that module was removed. It is still in the git
  history (commit `46e4b8a`) if lodging is ever wanted.
* Research for the restaurant ERP lives in the `muhsinmoosa/Hotel-erp` repository
  (`docs/research/swiggy-zomato-integration.md`). Its design is a menu with recipes (bill of materials) and
  raw-material stock, a channel adapter interface for online platforms, one orders table for every channel,
  KOTs, and recipe-driven "sold out" on every channel.
* A separate session built online orders (UrbanPiper and a sandbox provider, sealed credentials, a retried job
  queue, idempotent webhooks) on branch `ccr-40fa8756-wl09t7`. It was built against the retail POS before modules
  existed, so it used retail products and stock.

## Decision

* New module `restaurant`:
  * **Business-wide:** menu (categories, dishes with GST rate, veg/non-veg, kitchen station), recipes (ingredient
    quantities per portion), ingredients (unit, cost).
  * **Per outlet:** ingredient stock and its movements, dish on/off switch and price override, tables.
  * **Orders:** every channel lands in `restaurant_orders`: dine-in on a table, takeaway, delivery, and
    online (Swiggy, Zomato…).
  * **Kitchen:** lines go to the kitchen as **KOTs**, one per station. Sending a KOT deducts recipe ingredients.
    The kitchen display moves tickets new → preparing → ready → served.
  * **Bills:** billing, discounts and split payments; only cash can be overpaid.
  * **Cancellations:** cancelling gives back the ingredients of tickets the kitchen hadn't started.
  * **Availability:** a dish is available when switched on and its ingredients allow at least one portion. The
    same flag drives "sold out" on the platforms.
  * **Roles:** waiter, kitchen, biller. Limit: `restaurant.menu_items` (Free: 100 active dishes).
* **Online orders** were ported into `restaurant/online`:
  * Their provider interface, UrbanPiper and sandbox providers, credential sealing, connections, job worker and
    webhook parsing were kept almost unchanged.
  * What changed is the edge. The online package no longer touches retail products. It calls a `Restaurant`
    interface (menu with availability, ingest order, apply status or rider) that the restaurant module
    implements, and the restaurant calls back `MenuChanged`, `StockChanged` and `EnqueueOrderStatus`.
  * An incoming order is a restaurant order of type `online`. Accepting it sends its KOTs. When the kitchen marks
    every ticket ready, the platform is told the order is ready. Completion records the platform payment.
* The core gained two optional module hooks for this: `PublicRouter` (webhooks under `/public/<module>`) and
  `Runner` (background work such as the online worker).
* Branch `ccr-40fa8756-wl09t7` is superseded by this.

## Consequences

* Retail could reuse `restaurant/online` for quick-commerce later. That would mean moving the package into the
  core and giving retail its own `Restaurant`-style adapter.
* Food cost in reports uses each ingredient's current cost. A cost history is future work.
* Going live online still needs the steps in the research note: merchant listings, an UrbanPiper account and
  quote, and a sandbox run against their real API.
