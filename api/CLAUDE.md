# POS API

Go REST API (Gin, pgx, goose, OpenFGA, Ory Kratos and Hydra). It is a **core plus modules**: read
`../docs/modules.md` before adding a feature, and `../docs/decisions/` for why things are the way they are.
The architecture overview is in the root `README.md`.

## Layout

### Core (industry-neutral)
- `cmd/api`: config, picks modules (`MODULES`, default all), migrates, builds the OpenFGA model, wires and serves.
  `api healthcheck` is used by the container HEALTHCHECK.
- `internal/config`: env vars (`.env.example` lists all). Production requires fixed OpenFGA and Hydra client IDs.
- `internal/auth`: `Ory` authenticator.
  - Hydra bearer tokens are checked by introspection (scope `pos`, cached 30 s).
  - Kratos identity traits are looked up through the admin API (cached 5 min).
  - `EnsureHydraClients` creates the public PKCE clients in development.
  - `auth.UserFrom(c)` returns the caller. Only verified emails are trusted (`User.EmailVerified`).
- `internal/authz`: OpenFGA.
  - `core.fga` (tests in `core.fga.yaml`) plus each module's file are combined by `BuildModel` (modular, schema 1.2) and uploaded when they change.
  - `Require`, `Check` and `Apply` are the main calls.
  - Tuple changes go through `Enqueue` inside the transaction (`fga_outbox`), then `Outbox.Flush`.
  - `Memory` evaluates the same model, for tests.
- `internal/module`: the plug-in system.
  - `Module` interface: Info (roles, limits), Migrations, FGA, Routes, Usage.
  - `Registry`: clash checks, plans view, role lookup, `Mount` with the per-business "module on" gate (404 when off).
  - `CoreRoles` (manager) and `CoreLimits` (stores).
- `internal/modules`: `Available()` lists the compiled-in modules. `Select`, `Registry`, `Migrations`, `Model` and `Wire` are the glue. Its tests run every module's `.fga.yaml`.
- `internal/business`: businesses, locations (`stores`), staff and modules.
  - Staff hold several store roles; the `member` tuple is written with the first role and removed with the last.
  - Modules are turned on and off with `EnableModule` / `DisableModule`; at least one stays on.
  - Module-facing helpers: `RequireBusiness`, `RequireStore`, `Settings`, `CheckLimit`, `StoreBusiness`.
- `internal/db`: pgx pool plus goose. Core migrations live here; each module's migrations run after them, with their own version table.
- `internal/apperr`: error kinds → JSON.
  - 404 `not_found`, 403 `forbidden`, 422 `invalid` (with `field`), 409 `conflict`, 402 `plan_limit` (with `limit` key and `max`).
  - Answer 404, not 403, for things the caller can't see.
- `internal/plans` (plan IDs), `internal/money` (tax, rounding), `internal/qty` (decimal quantities ↔ thousandths), `internal/users` (local copy of identities).

### Modules (`internal/modules/<id>`)
- `retail`: supermarkets, groceries and shops. Role cashier; limit `retail.active_products` (Free 100).
  - `catalog`: categories and products; delete = archive; `StoreCatalog` is the till's view (`updatedSince` includes changes).
  - `inventory`: stock per store in thousandths, adjustments with `retail_stock_movements`, store price, reorder level.
  - `sales`:
    - Sales use client UUIDs and are idempotent. Prices come from the server, and only cash may be overpaid.
    - Numbering per store lives in `retail_store_counters`. Stock may go negative.
    - Refunds are partial, with cumulative shares. The daily report uses the store's timezone.
  - `perm` holds the relation names.
- `hotel`: hotels and guest houses. Roles receptionist and housekeeper; limit `hotel.rooms` (Free 10); a store is a property.
  - `rooms.go`: room types and rates (business-wide), rooms, housekeeping status.
  - `guests.go`: guests (business-wide).
  - `reservations.go`:
    - Availability per type is checked under a per-property lock (`hotel_settings` row).
    - The database's exclusion constraint `hotel_reservations_no_double_booking` refuses overlapping stays in one room (→ 409).
    - Assigning a room of another type moves the stay to that type (an upgrade).
    - Check-in needs a room and arrival ≤ today. Check-out posts the remaining nights (leaving early: up to today), requires a balance of 0 (422 `balance`), and marks the room dirty.
    - The board and availability live here too.
  - `folio.go`: room nights (one per night, a unique index), extra charges, payments and refunds; `NightAudit`.
  - `report.go`: occupancy, ADR, RevPAR, revenue and payments.

## Endpoints
Core:
- Public: `GET /health`, `GET /public/auth-config`, `GET /public/plans`, `GET /public/modules`
- Account and businesses:
  - `GET /me`
  - `POST /businesses` (`modules: ["retail"|"hotel"…]`), `GET|PUT /businesses/:bid`
  - `PUT|DELETE /businesses/:bid/modules/:module`
- Locations: `GET|POST /businesses/:bid/stores`, `GET|PUT /stores/:sid`
- Staff:
  - `GET|POST /businesses/:bid/members`, `DELETE /businesses/:bid/members/:uid`
  - `GET|POST /stores/:sid/members`, `DELETE /stores/:sid/members/:uid[?role=]`
- Platform: `GET /platform/businesses`, `PUT /platform/businesses/:bid/plan`

Retail (`/businesses/:bid/retail`, `/stores/:sid/retail`):
- `categories`, `products` (CRUD)
- `catalog`
- `inventory`, `inventory/adjustments`, `inventory/:pid`, `inventory/:pid/movements`
- `sales`, `sales/:id`, `sales/:id/refunds`
- `reports/daily`

Hotel (`/businesses/:bid/hotel`, `/stores/:sid/hotel`):
- `room-types` (business)
- `rooms`, `rooms/:rid`, `rooms/:rid/housekeeping`
- `board`, `availability?from=&to=`, `guests`
- `reservations` (GET filters: `status`, `date`, `arriving`, `leaving`, `q`)
- `reservations/:id` plus actions `/assign`, `/check-in`, `/check-out`, `/cancel`, `/no-show`, `/folio`
- `night-audit`, `reports/daily`

Keep `../packages/api-client/src` in step: `client.ts` (core), `<module>.ts` and `<module>-types.ts`.

## Rules
- Postgres is the source of truth; OpenFGA is the authority for permission checks. Write tuples only through `authz.Enqueue` in the same transaction as the row change.
- Scope every query by business or store ID. Modules reference core tables only (never another module's) and prefix their tables with their ID.
- Money is `int64` minor units plus the business's 3-letter currency. Never use floats for money. Clients send IDs and quantities; prices, tax and totals are computed on the server.
- Enforce plan limits with `CheckLimit` inside the transaction that adds the thing.
- Keep handlers thin; logic belongs in the services, with HTTP tests in `internal/apitest`.

## Commands
`make run` · `make test` (needs `TEST_POSTGRES_URL`; the compose stack has `pos_test`) · `make vet` · `make fmt` · `make build` ·
`make e2e` (against the compose stack: Kratos → Hydra PKCE → API → OpenFGA, both modules).
CI: `gofmt -l .` must be empty, then `go vet ./...` and `go test -race ./...`. To test the model with the OpenFGA CLI: `fga model test --tests internal/modules/hotel/hotel.fga.yaml` (from `api/`, uses `fga.mod`).
