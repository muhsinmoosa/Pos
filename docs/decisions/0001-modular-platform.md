# 0001: A core with pluggable industry modules

Status: accepted, 2026-11-30

## Context

The product started as a supermarket and grocery POS. We are now adding a hotel (restaurant) ERP, and other kinds
of business (clothing stores and more) will follow. If each new vertical went into the same packages and tables, every
addition would touch everything, and a restaurant customer would carry barcode tills they never use.

## Decision

* **Core**:
  * sign-in (Ory Kratos + Hydra), businesses (tenants), locations (`stores`: a shop, a branch, a restaurant outlet) and staff
  * plans, the OpenFGA core model and the permission outbox
  * the module registry, and `business_modules` (which modules each business has turned on)
* **Modules** (`api/internal/modules/<id>`). Each brings:
  * its own tables (`<id>_*`, migrations with their own goose version table)
  * an OpenFGA module file (`extend type business|store`; OpenFGA modular models, schema 1.2)
  * store roles, plan limits, routes under `/businesses/:bid/<id>` and `/stores/:sid/<id>`, and a typed sub-client in `@pos/api-client`
* **Retail** moved out of the core into the first module, and **restaurant** is the second (see ADR 0002: "hotel"
  means restaurant here). Turning a module off hides it
  (404) and keeps its data.
* Staff can hold **several store roles** (`store_members` key is `(store, user, role)`), because one person often
  works in two modules: the waiter is also the cashier at the packaged-snacks counter.
* **Plan limits** are declared by whatever they limit: the core declares `stores`, retail declares
  `retail.active_products`, restaurant declares `restaurant.menu_items`. `business.CheckLimit` enforces all of them the same way.
* The test authorizer (`authz.Memory`) evaluates the real combined model, and each module's `.fga.yaml` tests
  run against it in `go test`. So module permissions are tested without a live OpenFGA, and with one through
  `fga model test` and `fga.mod`.

## Consequences

* Adding a vertical means adding one package and one line in `modules.Available`, plus app screens (see `docs/modules.md`).
* Modules can't use each other's data. Anything shared moves into the core first.
* "Store" is the core's word for a location. Restaurant screens call it an outlet.
* This was done before any production data existed, so the first core migration was rewritten rather than
  migrated: development databases must be recreated.
