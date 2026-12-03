# POS API

Go REST API (Gin, pgx, goose, OpenFGA, Ory Kratos and Hydra). It is a **core plus modules**: read
`../docs/modules.md` before adding a feature, and `../docs/decisions/` for why things are the way they are.
The architecture overview is in the root `README.md`.

## Layout

### Core (industry-neutral)
- `cmd/api`: config, picks modules (`MODULES`, default all), migrates, builds the OpenFGA model, wires and serves
  (plus the outbox, the modules' runners and `RunCampaigns`).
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
  - `Module` interface: Info (roles, limits), Migrations, FGA, Routes, Usage. Optional: `PublicRouter` (routes
    under `/public/<id>`, e.g. webhooks), `Runner` (background work), `Reporter` / `DocumentFinder` (`report.go`)
    and `Alerter` (`alert.go`: dashboard alerts; `AlertRows` decodes a `json_agg` row).
  - `Registry`: clash checks, plans view, role lookup, `Mount` with the per-business "module on" gate (404 when off).
  - `CoreRoles` (manager) and `CoreLimits` (stores).
- `internal/modules`: `Available()` lists the compiled-in modules. `Select`, `Registry`, `Migrations`, `Model` and `Wire` are the glue. Its tests run every module's `.fga.yaml`.
- `internal/business`: businesses, locations (`stores`), staff and modules.
  - Staff hold several store roles; the `member` tuple is written with the first role and removed with the last.
  - Modules are turned on and off with `EnableModule` / `DisableModule`; at least one stays on.
  - Module-facing helpers: `RequireBusiness`, `RequireStore`, `Settings`, `CheckLimit`, `StoreBusiness`; commerce
    (`Seller`, `TaxRate`, customers, `RecordPayment`, `Approve`, `Audit`, suppliers) and growth helpers, listed in
    `../docs/modules.md`.
  - Commerce: `taxrates.go`, `customers.go` (credit/khata), `suppliers.go`, `shifts.go` (X/Z, `RecordPayment`),
    `audit.go` (PINs, `Approve`, audit log), `reports.go` + `gstr1.go` (built from modules' `Documents`),
    `outlets_report.go` (every location side by side for head office).
  - Chain controls: business relation `can_manage_chain` (owner/admin) is head office; modules keep and enforce
    their own chain rules and price zones and let head office through.
  - Growth: `settings.go` (per-business JSON sections in `business_settings`; `Integrations` = providers from
    config, `DevIntegrations` sandboxes by default), `loyalty.go` (points as expiring lots, FIFO), `vouchers.go`
    (gift vouchers, store credit), `messages.go` (templates, consent, `message_log`), `campaigns.go` (offers to
    customers with `marketing_opt_in`: segments from the customers and the modules' documents, preview, idempotent
    create, `RunCampaigns` sends 20 every 3 s in the background with an optional gift voucher each, kept only when
    the message went out; at most once: the recipient is committed as `sending` before the message leaves and
    stale ones are settled by `recoverCampaigns`, never resent; `can_send_offers`), `alerts.go` (core alerts plus every module's `Alerter`), `einvoices.go` (one per module
    document), `exports.go` (Tally XML, journal CSV), `payintents.go` (UPI QR, card terminals). Routes in
    `growth_http.go`.
  - Card terminals: `Integrations.Terminals` by provider name (`sandbox`, `pinelabs` with `PINELABS_API_URL`,
    `razorpay_pos` with `EZETAP_API_URL`). Each provider's `Fields()` are account fields (the business's credentials,
    sealed with AES-GCM by `PAYMENTS_SECRET` under `sealed` in the payments JSON, never returned; GET lists
    `connected` providers) and device fields (per entry of `payments.terminals`, each at one store or any). A card
    intent takes the counter's `terminal` (or the store's only one) and remembers it for status and cancel.
  - UPI QR: with `payments.upiProvider` "" the QR is our `upi://pay` link from the business's UPI ID and the cashier
    confirms (audited). With a provider of `Integrations.UPIQR` (`sandbox`, `razorpay` with `RAZORPAY_API_URL`; the
    `payments.QR` interface) the provider makes a single-use code per bill (16 minutes), `PaymentStatus` polls it,
    confirm is refused and cancel closes the code (409 when it was paid meanwhile). Its account is sealed like a
    terminal's, by provider name (so QR and terminal provider names must differ). The picture goes to the till once,
    as `qrImage` (a data: URI) in the start response; only the provider's link is saved (`link`).
  - Sub-packages, no database: `einvoice` (IRP payload, IRN, sandbox, GSP client, ZATCA TLV QR), `messaging`
    (WhatsApp Cloud API, Twilio-style SMS, `Log`), `payments` (UPI deep link, `Terminal`, sandbox,
    `PineLabs`, `Ezetap`, `QR`, `SandboxQR`, `RazorpayQR`, `Sealer`), `accounting` (vouchers → Tally XML / CSV), `minor` (minor units → decimal text).
- `internal/db`: pgx pool plus goose. Core migrations live here; each module's migrations run after them, with their own version table.
- `internal/apperr`: error kinds → JSON.
  - 404 `not_found`, 403 `forbidden`, 422 `invalid` (with `field`), 409 `conflict`, 402 `plan_limit` (with `limit` key and `max`).
  - Answer 404, not 403, for things the caller can't see.
- `internal/plans` (plan IDs), `internal/money` (tax, rounding), `internal/qty` (decimal quantities ↔ thousandths), `internal/users` (local copy of identities).

### Modules (`internal/modules/<id>`)
- `retail`: supermarkets, groceries and shops. Role cashier; limit `retail.active_products` (Free 100).
  - `catalog`: categories and products; delete = archive; `StoreCatalog` is the till's view (`updatedSince` includes changes).
    - Products: core tax rate (`taxRateId`, else the legacy `taxRateBps`), `taxCode` (HSN/SAC), MRP (`aboveMrp`), PLU,
      `trackBatches`, extra barcodes and packs (`retail_product_barcodes`: pack size, own price), variants (a parent
      with `variant_options` isn't sold; variants have `parent_id` + `attributes`).
    - `Resolve` / `scan`: a code is a product barcode or SKU, a pack barcode, or a weighing-scale label.
    - `promotions.go`: promotions (applied by `promo`; `store_id` = one store only) and price lists, a customer's list
      in `retail_customer_price_lists`.
    - `chain.go`: chain rules (`store_prices`, `store_promotions` in `retail_settings`), price zones
      (`retail_price_zones`, `retail_zone_prices`, `retail_store_zones`; saving touches the products so offline
      tills resync), store-run promotions (`can_run_store_promotions` + the rule; 403 when off). Till price =
      customer price list, store price, zone price, product price.
  - `settings`: per-business retail settings (discount approval threshold, scale label format, near-expiry days,
    expired policy) and the EAN-13 scale label decoder.
  - `stock`: `Apply` changes stock, logs the movement and keeps batches (in: by batch number/expiry; out: first
    expiry first, expired only when the policy allows); `Next` numbers every store document series.
  - `promo`: pure promotion engine (buy X get Y, slabs, discounts, bundles; schedules, coupons; one per line, best first).
  - `inventory`: stock per store in thousandths, adjustments (batch aware), store price (422 `priceOverride` when
    the chain rules lock it and the caller isn't head office), zone price, reorder level; `batches.go`
    (expiry report), `counts.go` (count sessions, variance at cost, apply), `transfers.go` (send, receive, cancel).
  - `purchasing`: purchase orders, goods received (tax-exclusive bills, landed cost with charges → product and batch
    cost, `PostSupplier` bill), purchase returns (debit notes), reorder suggestions → draft order. Core `can_purchase`.
  - `sales`:
    - Sales use client UUIDs and are idempotent. `price` works out a sale on the server (price list, store price,
      packs, scale labels, promotions, line and bill discounts, tax per line by place of supply, round-off); sales,
      `sales/quote` and exchanges share it. Only cash may be overpaid.
    - Lines store taxable, tax and components; sales store the seller snapshot, customer, place of supply.
    - Payments: `account` (ChargeCustomer), `points`, `voucher`, card/UPI intents, all with `RecordPayment`; points
      earned on money spent. Discounts above the threshold need `Approve` + `Audit`. After commit: `SendReceipt`
      and `RegisterEInvoice`.
    - Numbering per store lives in `retail_store_counters`. Stock may go negative (expired batches excepted).
    - Refunds are credit notes (`R` series) through `Approve` + `Audit`, with cumulative shares; the last one gives the
      round-off back; to account, points, voucher or store credit. Exchanges = refund + sale in one transaction.
    - Held bills (`retail_held_bills`) are per store; recall deletes. `documents.go` implements `module.Reporter`
      and `module.DocumentFinder`. The daily report uses the store's timezone.
  - `alerts.go` (`module.Alerter`): low stock against the reorder level, expired and near-expiry batches, transfers to receive.
  - `perm` holds the relation names.
- `restaurant`: restaurants ("hotels" in South Asian usage; ADR 0002). Roles waiter, kitchen, biller; limit
  `restaurant.menu_items` (Free 100 active dishes); a store is an outlet.
  - `menu.go`: categories, dishes (core tax rate or legacy bps, tax code, veg/non-veg, station, packaging charge),
    recipes (ingredient quantity per portion), and the outlet menu.
    - Outlet menu: price override and on/off switch, `portionsLeft` from ingredient stock, serving hours
      (`inWindow`) and channels, `available`. Combos are available as their parts allow.
    - Price = the outlet's override, else its price zone's, else the menu price (`zonePrice` shown).
      A dish with variants is priced by variant: the zone's variant price (`restaurant_zone_variant_prices`,
      a `variantId` on the zone's price entry), else the variant's menu price.
    - `menuChanged` and `stockChanged` tell the online channels.
  - `chain.go`: chain rules (`restaurant_chain_settings`: outlet prices, outlet on/off switch; enforced in
    `SetOutletItem` with 422 `priceOverride` / `enabled`, shown per caller as `priceLocked` / `switchLocked`) and
    price zones (`restaurant_price_zones`, `restaurant_zone_prices`, `restaurant_outlet_zones`; saving re-sends
    online menus). Head office (`can_manage_chain`) is not bound by the rules.
  - `options.go`: variants (price, recipe scale), add-on groups (min/max), combos (parts), channels and serving
    hours per category and dish; `choose` prices a line's choice.
  - `settings.go`: outlet billing rules (service charge %, its order types and tax rate, discount approval
    threshold, QR ordering) and the central kitchen flag.
  - `stock.go`: ingredients (business-wide, prep items with batch recipes); stock per outlet with
    `restaurant_stock_movements`; `consumeKOT` deducts or returns recipe ingredients (scaled by variant, combo parts).
  - `prep.go`: production of prep items, wastage with reasons (audited) and its report, day-end counts with variance.
  - `purchasing.go`: purchase orders and goods received for ingredients from core suppliers (`can_purchase`);
    receiving adds stock, sets costs and posts the bill with `PostSupplier`.
  - `tables.go`: tables (with a QR token) and the floor (each table with its running order, guest lines, checks).
  - `orders.go`: one order flow for every channel (dine_in on a table, takeaway, delivery, online).
    - Lines (client IDs, variant, add-ons, course, seat) snapshot their tax rate and tax code. Voids of sent lines,
      big discounts, cancel and reopen go through `biz.Approve` (manager PIN) and `biz.Audit`.
    - Customers from the core (`customerId`): B2B bills, place of supply, "account" payments.
    - Bill gives the invoice number (`next_invoice_no`). Payments: client IDs, tips, `RecordPayment` (shifts),
      account, points, vouchers and payment intents; when paid, points are earned and (after the commit) the bill is
      messaged and a B2B bill e-invoiced. Cancel gives back the ingredients of tickets the kitchen hadn't started.
    - Numbering lives in `restaurant_settings`, under a row lock.
    - The partial unique index `restaurant_orders_table_open_key` allows one running order per table.
  - `billing.go`: `recalc` stores per line the discount share, taxable, tax and components (`tax.Compute`,
    inter-region by the customer's region), the packaging and service charges (`restaurant_order_charges`) and the
    round-off. Paid orders are never recomputed.
  - `split.go`: split into checks (items, equal, seat; each its own order with `parent_id`) and merge orders.
  - `refunds.go`: refunds of paid bills as credit notes (`MAIN/CN/00001`, `next_credit_note_no`): client UUIDs, lines
    and quantities (charges follow in proportion) or an amount spread over the bill, cumulative shares (the last one
    gives back what is left and the round-off). Billing counter + `Approve` (`can_void` or a manager's PIN) + `Audit`;
    reason required; money back by method with `RecordPayment`, `CreditCustomer`, `RefundPoints`, `RefundToVoucher`,
    `IssueStoreCredit`. No stock movement (food is eaten). Online orders are refunded by the platform.
  - `kitchen.go`: central kitchen. Outlets raise indents (`can_purchase`), the kitchen reviews and dispatches
    (`can_run_outlet`; production is the usual `Produce`), the outlet receives (`can_purchase`) with per-line
    discrepancies (audited `restaurant.transfer_discrepancy`). Stock moves as `transfer_out` / `transfer_in`; each line
    keeps the cost it left at (ingredient costs are business-wide).
  - `documents.go`: `module.Reporter` and `module.DocumentFinder` (paid orders as invoices, refunds as credit notes).
  - `alerts.go` (`module.Alerter`): ingredients at or below their reorder level, indents for a central kitchen, kitchen
    transfers to receive.
  - `qr.go`, `guestpage.go`: QR table ordering (public routes, a dependency-free guest page); guest lines wait for
    a waiter's accept.
  - `reservations.go`: reservations and waitlist; seating opens a dine-in order.
  - `kot.go`: sending a KOT makes one ticket per station and course (only accepted lines; a `requestId` makes
    retries no-ops) and deducts ingredients. The kitchen display moves tickets new → preparing → ready → served,
    forward only. When every ticket of an online order is ready, the platform is told.
  - `online_orders.go`: implements `online.Restaurant`.
    - A provider order becomes a restaurant order of type `online`; resending it is idempotent.
    - `SetOnlineStatus`: accept sends the KOTs; then ready, dispatched, completed (paid online); cancel needs a
      manager once accepted.
    - Provider-side updates (`ApplyStatus`, `ApplyRider`) only move orders forward.
    - On completion, a platform phone that matches one customer (last 10 digits) earns them points
      (`loyalty_customer_id`; the bill stays the platform's).
  - `online/`: online ordering, ported from branch `ccr-40fa8756-wl09t7`; on with `ONLINE_ORDERS_ENABLED=true`.
    - Providers behind the `Provider` interface: `UrbanPiper` and `Sandbox`.
    - One connection per outlet, with credentials sealed by AES-GCM (`ONLINE_ORDERS_SECRET`).
    - Webhooks arrive at `/public/restaurant/online/:cid/webhook/:token`; only the token's hash is stored.
    - Listed dishes live in `restaurant_online_items`. Availability changes are sent as diffs against
      `restaurant_channel_item_state`.
    - `Worker` runs `restaurant_channel_jobs` in order per connection, with backoff and 8 attempts. Menu pushes are
      debounced 60 s and deduplicated (Zomato hides the restaurant from search briefly on every menu update).
      Availability is re-synced every 30 s.
  - `report.go`: daily report (sales by channel, payments, top items, ingredient consumption and food cost).

## Endpoints
Core:
- Public: `GET /health`, `GET /public/auth-config`, `GET /public/plans`, `GET /public/modules`
- Account and businesses:
  - `GET /me`
  - `POST /businesses` (`modules: ["retail"|"restaurant"…]`), `GET|PUT /businesses/:bid`
  - `PUT|DELETE /businesses/:bid/modules/:module`
- Locations: `GET|POST /businesses/:bid/stores`, `GET|PUT /stores/:sid`
- Staff:
  - `GET|POST /businesses/:bid/members`, `DELETE /businesses/:bid/members/:uid`
  - `GET|POST /stores/:sid/members`, `DELETE /stores/:sid/members/:uid[?role=]`
- Platform: `GET /platform/businesses`, `PUT /platform/businesses/:bid/plan`
- Tax: `GET /public/tax-presets`, `GET|POST /businesses/:bid/tax-rates`, `PUT …/tax-rates/:rid`, `POST …/tax-rates/preset`
- Customers (`marketingOptIn`, `birthday`; left out = unchanged): `GET|POST /businesses/:bid/customers` (`q`, `due`), `GET|PUT …/:cid`, `GET …/:cid/ledger`, `POST …/:cid/payments`,
  `POST …/:cid/adjustments`, `GET …/:cid/points`, `POST …/:cid/points/adjustments`, `POST …/:cid/messages/dues`
- Suppliers: `GET|POST /businesses/:bid/suppliers`, `GET|PUT …/:spid`, `GET …/:spid/ledger`, `POST …/:spid/payments`
- Shifts: `GET|POST /stores/:sid/shifts`, `GET …/current`, `GET …/:shid`, `POST …/:shid/cash`, `POST …/:shid/close`
- PIN and audit: `GET|PUT /businesses/:bid/pin`, `GET /businesses/:bid/audit` (`storeId`, `action` prefix, `from`, `to`)
- Reports: `GET /businesses/:bid/reports/sales|tax|gstr1|documents.csv` (`from`, `to`, `storeId`), `GET …/reports/outlets`
  (every location compared; business-wide `can_view_reports`)
- Growth settings: `GET /businesses/:bid/settings`, `PUT …/settings/loyalty|messaging|einvoice|accounting|payments`
- Vouchers: `GET|POST /businesses/:bid/vouchers` (`q`, `active`), `GET …/:code`, `POST …/:code/void`
- Messages: `GET /businesses/:bid/message-templates`, `PUT …/message-templates/:key/:channel`, `GET /businesses/:bid/messages`,
  `POST /stores/:sid/messages/receipt`
- Offers: `POST /businesses/:bid/campaigns/preview`, `GET|POST /businesses/:bid/campaigns` (`clientId`; same again = 200),
  `GET …/campaigns/:cid` (with `recipientList`), `POST …/campaigns/:cid/cancel`
- Dashboard alerts: `GET /businesses/:bid/alerts` (`storeId`)
- E-invoices: `POST /stores/:sid/einvoices`, `GET /businesses/:bid/einvoices`, `POST …/einvoices/:eid/cancel`, `POST …/einvoices/:eid/eway-bill`
- Accounting export: `GET /businesses/:bid/exports/tally.xml`, `GET …/exports/journal.csv`
- Payments: `POST /stores/:sid/payments` (upi | card, `terminal`; a UPI provider's code comes back as `qrImage`),
  `GET …/payments/:pid` (polls the terminal or the UPI provider), `POST …/:pid/confirm` (UPI the cashier confirms; 422 for a provider's code),
  `POST …/:pid/cancel` (409 when the card was already charged or the QR code already paid: the intent is then succeeded)

Retail (`/businesses/:bid/retail`, `/stores/:sid/retail`):
- Business: `categories`, `products` (CRUD; `parentId` filter), `settings`, `promotions` (CRUD, `storeId`), `price-lists` (CRUD),
  `customers/:cid/price-list`, `chain` (GET, PUT), `price-zones` (CRUD)
- Store chain: `chain` (the rules for the caller here, zone), `promotions` (GET: those that apply here; POST, PUT, DELETE
  `promotions/:prid`: the store's own)
- Till: `catalog` (`barcode` matches packs, `parentId`), `scan?code=`, `sales` (`customerId` filter), `sales/quote`,
  `sales/:id`, `sales/:id/refunds`, `exchanges`, `held-bills`, `held-bills/:hid/recall`, `reports/daily`
- Stock: `inventory`, `inventory/adjustments`, `inventory/:pid`, `inventory/:pid/movements`, `batches` (`status`
  near_expiry | expired), `counts`, `counts/:cid`, `/items`, `/apply`, `/cancel`, `transfers` (`direction`),
  `transfers/:tid`, `/receive`, `/cancel`
- Purchasing: `purchase-orders`, `purchase-orders/:poid` (PUT drafts), `/status`, `grns`, `grns/:gid`,
  `purchase-returns`, `purchase-returns/:rid`, `reorder`, `reorder/draft`

Restaurant (`/businesses/:bid/restaurant`, `/stores/:sid/restaurant`):
- Business: `categories`, `items` (with `recipe`), `ingredients` (CRUD), `chain` (GET, PUT), `price-zones` (CRUD)
- Outlet menu, tables and floor: `menu`, `menu/:iid` (on/off, price), `tables`, `tables/:tid`, `floor`
- Orders:
  - `orders` (GET filters: `status` incl. `running`, `type`, `date`, `q`; POST to open one), `orders/:oid`, `orders/:oid/invoice`
  - actions `/lines`, `/lines/:lid/void`, `/kot` (`course`, `requestId`), `/move`, `/bill`, `/reopen`, `/payments`,
    `/cancel`, `/customer`, `/service-charge`, `/split`, `/merge`, `/guest-lines`, `/online-status`, `/refunds`
  - `refunds` (`date`, `orderId`), `refunds/:rid` (credit note with the seller, for printing)
- Outlet: `settings` (GET, PUT), `tables/:tid/qr`, `reservations[/:rid]`, `reservations/:rid/seat`
- Purchasing: `purchase-orders[/:pid]`, `purchase-orders/:pid/cancel`, `goods-receipts[/:gid]`
- Prep and stock: `production`, `wastage`, `stock-counts[/:cid]`, `reports/wastage`
- Central kitchen: `kitchens`, `indents` (`direction` outgoing | incoming, `status`; POST), `indents/:iid`, `/review`,
  `/cancel`, `kitchen-transfers` (`direction`, `status`; POST dispatches), `kitchen-transfers/:tid`, `/receive`
- Kitchen: `kots` (filters `status`, `station`), `kots/:kid/status`
- Stock and reports: `stock`, `stock/adjustments`, `stock/:gid/movements`, `reports/daily`
- Online ordering:
  - `online/providers`, `online/connections[/:provider]` (PUT, DELETE, `/menu-sync`, `/store-status`, `/jobs`, `/jobs/retry`)
  - `online/items[/:iid]`, `online/simulate`
  - Public: `POST /public/restaurant/online/:cid/webhook/:token`
- QR ordering (public): `GET /public/restaurant/qr/:token` (guest page), `GET …/menu`, `GET|POST …/order`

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
CI: `gofmt -l .` must be empty, then `go vet ./...` and `go test -race ./...`. To test the model with the OpenFGA CLI: `fga model test --tests internal/modules/restaurant/restaurant.fga.yaml` (from `api/`, uses `fga.mod`).
