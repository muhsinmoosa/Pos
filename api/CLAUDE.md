# POS API

Go REST API (Gin) for the POS. Architecture overview: the root `README.md`.

## Layout
- `cmd/api`: config, wiring, graceful shutdown. `api healthcheck` is used by the container HEALTHCHECK.
- `internal/config`: env vars (`.env.example` lists all). Production requires fixed OpenFGA and Hydra client IDs.
- `internal/auth`: `Ory` authenticator.
  - Bearer tokens are checked with Hydra introspection (scope `pos`, cached 30 s).
  - Identity traits come from the Kratos admin API (cached 5 min).
  - `X-Session-Token` or the Kratos cookie goes through `/sessions/whoami`.
  - `EnsureHydraClients` creates or updates the public PKCE clients by name in development.
  - `auth.UserFrom(c)` returns the caller. `User.EmailVerified` gates every email-based trust.
- `internal/authz`: OpenFGA.
  - `model.fga` is embedded; its tests are in `model.fga.yaml`.
  - `Require`, `Check` and `Apply` are the main calls.
  - `Enqueue` writes tuple changes to `fga_outbox` inside the caller's transaction, and `Outbox.Flush` applies them after commit.
  - `Memory` is an in-process copy of the model for tests. `TestModelAndMemoryAgree` keeps it in step with `model.fga.yaml`.
- `internal/db`: pgx pool plus goose migrations (`migrations/*.sql`, applied on start). Add a new numbered file; never edit an applied one.
- `internal/apperr`: error kinds → JSON.
  - 404 `not_found`, 403 `forbidden`, 422 `invalid` (with `field`), 409 `conflict`, 402 `plan_limit`.
  - Something you can't view is reported as 404, not 403.
- `internal/plans`: Free (1 store, 100 active products) and Pro (unlimited).
- `internal/business`:
  - businesses (`Mine`, `Create` with an optional first store "MAIN", `SetPlan`)
  - stores (`CreateStore` locks the business row and checks the store limit)
  - staff (business admin; store manager or cashier, added by verified email)
  - `RequireStore` and `RequireBusiness` helpers used by every feature
- `internal/catalog`:
  - categories and products, with the active-products limit (`checkActiveLimit`, row lock)
  - delete = archive
  - `StoreCatalog` gives the till's view; with `updatedSince` it also returns inactive or changed items
- `internal/inventory`: stock per store in thousandths (`quantity_milli`), adjustments with a `stock_movements` log, store price override, reorder level.
- `internal/sales`:
  - Sales use client UUIDs and are idempotent.
  - Prices come from the server. `LineTax` handles inclusive and exclusive tax.
  - Only cash may be overpaid; the rest comes back as change. Per-store numbering is `stores.next_sale_no`, under a row lock.
  - Stock may go negative.
  - Refunds take partial quantities; amounts come from cumulative shares so there is no rounding drift.
  - The daily report uses the store's timezone.
- `internal/channels` (optional, `ONLINE_ORDERS_ENABLED=true`): online orders from Swiggy, Zomato, ... through a provider.
  - `Provider` interface; `UrbanPiper` (aggregator) and `Sandbox` (no outside calls, "simulate order"). Direct Swiggy or
    Zomato integrations would be more providers.
  - Connections per store (`channel_connections`); credentials sealed with AES-GCM (`ONLINE_ORDERS_SECRET`); webhooks
    at `/public/channels/:cid/webhook/:token` (only the token's hash is stored, shown once).
  - Online menu: `channel_items` (listed, available, sync_stock). Item ref IDs sent to providers are product UUIDs.
    Availability changes are sent as diffs against `channel_item_state`.
  - Orders: `online_orders`; accepting deducts stock (`stock_movements.reason = 'online_order'`), cancelling returns it.
    Provider-side status updates only move orders forward.
  - Provider calls go through `channel_jobs`: `Worker` runs them in order per connection and group (menu+stock, order
    status, store status), with backoff, 8 attempts. Menu pushes are debounced 60 s and deduplicated (Zomato hides the
    restaurant from search briefly on every menu update). `Worker` also syncs availability with stock every 30 s.
- `internal/qty`: decimal quantity ↔ milli conversion and rounding (half away from zero).
- `internal/apitest`: full HTTP tests against Postgres (`TEST_POSTGRES_URL`), using `authz.Memory` and a header authenticator.

## Endpoints
Public:
- `GET /health`, `GET /public/auth-config`, `GET /public/plans`

Signed in, account and business:
- `GET /me`
- `POST /businesses`, `GET|PUT /businesses/:bid`
- `GET|POST /businesses/:bid/stores`, `GET|PUT /stores/:sid`

Signed in, catalog:
- `GET|POST /businesses/:bid/categories`, `PUT|DELETE /businesses/:bid/categories/:cid`
- `GET|POST /businesses/:bid/products`, `GET|PUT|DELETE /businesses/:bid/products/:pid`
- `GET /stores/:sid/catalog` (`q`, `barcode`, `updatedSince`)

Signed in, stock and sales:
- `GET /stores/:sid/inventory`, `POST /stores/:sid/inventory/adjustments`, `PUT /stores/:sid/inventory/:pid`
- `GET /stores/:sid/inventory/:pid/movements`
- `POST|GET /stores/:sid/sales`, `GET /stores/:sid/sales/:id`, `POST /stores/:sid/sales/:id/refunds`
- `GET /stores/:sid/reports/daily?date=`

Signed in, staff:
- `GET|POST /businesses/:bid/members`, `DELETE /businesses/:bid/members/:uid`
- `GET|POST /stores/:sid/members`, `DELETE /stores/:sid/members/:uid`

Online orders (only with `ONLINE_ORDERS_ENABLED=true`):
- `POST /public/channels/:cid/webhook/:token` (provider webhooks)
- `GET /channels/providers`
- `GET /stores/:sid/channels`, `PUT|DELETE /stores/:sid/channels/:provider`
- `POST /stores/:sid/channels/:provider/menu-sync`, `POST /stores/:sid/channels/:provider/store-status`
- `GET /stores/:sid/channels/:provider/jobs`, `POST /stores/:sid/channels/:provider/jobs/retry`
- `GET /stores/:sid/channel-items`, `PUT /stores/:sid/channel-items/:pid`
- `GET /stores/:sid/online-orders`, `GET /stores/:sid/online-orders/:id`, `POST /stores/:sid/online-orders/:id/status`
- `POST /stores/:sid/online-orders/simulate` (sandbox)

Platform admins:
- `GET /platform/businesses`, `PUT /platform/businesses/:bid/plan`

Keep `packages/api-client/src` (types + client) in step with any endpoint change.

## Checks
`gofmt -l .` is empty, `go vet ./...` passes, `make test` passes. `make e2e` runs against the compose stack.
