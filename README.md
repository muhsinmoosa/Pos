# POS

A hosted business platform with native apps. It has a small **core** (sign-in, businesses, locations, staff, plans,
permissions) and **modules** for each kind of business, which a business turns on:

* **retail**: point of sale for supermarkets, hypermarkets, groceries and shops.
  * Barcode and weighing-scale tills that work offline, packs, variants, MRP, promotions and price lists, held bills,
    exchanges, tax invoices and credit notes.
  * Chains: head office decides whether stores set their own prices and run their own promotions; price zones.
  * Stock per store with batches and expiry, counts, transfers; purchasing (orders, goods received, returns,
    reorder suggestions); barcode and shelf labels.
* **restaurant**: hotel (restaurant) ERP.
  * Menu and recipes (variants, add-ons, combos, menus by time and channel), ingredient stock with purchasing,
    prep production, wastage and day-end counts.
  * Tables, reservations and waitlist, QR table ordering, courses, KOT and a kitchen display.
  * Bills with tax components, service and packaging charges, tips, split checks and merged tables, offline order
    taking; refunds of paid bills as credit notes.
  * Central kitchen: outlets raise indents, the kitchen makes and dispatches, outlets receive (with discrepancies).
  * Chains: head office decides whether outlets set their own dish prices and switch dishes on and off; price zones
    (a price list per group of outlets, used by the till and online menus).
  * Swiggy and Zomato orders through UrbanPiper, with dishes going "sold out" when their ingredients run out.
  * Research: [`muhsinmoosa/Hotel-erp`](https://github.com/muhsinmoosa/Hotel-erp); see
    [ADR 0002](docs/decisions/0002-restaurant-module-and-online-orders.md).

More modules (a clothing store, for example) plug in the same way: see [`docs/modules.md`](docs/modules.md) and
[ADR 0001](docs/decisions/0001-modular-platform.md).

| Part | Tech | Where |
|---|---|---|
| API (hosted) | Go 1.27, Gin, Postgres (pgx + goose) | [`api/`](api) |
| Sign-in | **Ory Kratos** (identities, sign-up, verification) + **Ory Hydra** (OAuth 2.0 / OIDC for the apps) | [`deploy/ory/`](deploy/ory) |
| Permissions | **OpenFGA** (relationship-based access control) | core [`core.fga`](api/internal/authz/core.fga) + one file per module ([`api/fga.mod`](api/fga.mod)) |
| Desktop: Windows, macOS, Linux (+ the same UI as a web app) | Electron + React + Vite | [`apps/desktop/`](apps/desktop) |
| Mobile: Android, iOS | Expo (React Native) | [`apps/mobile/`](apps/mobile) |
| Shared typed API client | TypeScript | [`packages/api-client/`](packages/api-client) |

## What the core gives every module

Shared by every kind of business (screens on desktop and mobile; contracts in [`docs/modules.md`](docs/modules.md)):

| Area | What |
|---|---|
| Tax and invoices | Tax rates of any country (components, inter-region), legal details, tax ID per location, round-off |
| Customers and suppliers | Credit (khata) with statements and dues, supplier ledgers and payments |
| Cash | Shifts with float, pay in/out, X and Z reports; manager PIN approvals; audit log |
| Reports | Sales and tax across modules and locations, locations compared side by side (head office), HSN summary, GSTR-1 JSON, CSV, Tally XML, journal CSV (shared from the phone on mobile); owner dashboard with alerts (low stock, expiry, transfers to receive, dues, cash differences, many refunds) |
| Chain controls | Head office (`can_manage_chain`: owner/admin) sets what locations may change themselves; each module enforces its own rules |
| Growth | Loyalty points, gift vouchers and store credit, WhatsApp/SMS bills and offers (segments, a voucher per customer, opt-in and opt-out), e-invoices (India IRN, Saudi ZATCA QR), dynamic UPI QR (confirmed by the cashier, or by Razorpay with its QR codes) and card terminals (Pine Labs Plutus Cloud, Razorpay POS / Ezetap) |
| Hardware (desktop) | ESC/POS receipts and kitchen tickets over the network, CUPS or the Windows spooler (raw), cash drawer, customer display, serial scale |

Outside services are configured on the server (`.env.example`: WhatsApp, SMS, GSP, card terminal providers); development uses sandboxes.

## Plans

| Limit key | Declared by | Free | Pro |
|---|---|---|---|
| `stores` (locations) | core | 1 | unlimited |
| `retail.active_products` | retail | 100 at a time (inactive and deleted ones don't count) | unlimited |
| `restaurant.menu_items` | restaurant | 100 active dishes at a time | unlimited |

Each limit is declared next to what it limits (`module.CoreLimits`, each module's `Info().Limits`), and
`business.CheckLimit` enforces it in the same transaction as the change, holding a lock on the business row so
concurrent requests can't go over. Going over answers `402 {"error":"plan_limit","limit":"<key>","max":N}`, and
the apps show an "Upgrade to Pro" notice.
For now, platform admins change plans (`PUT /platform/businesses/:id/plan`). A payment provider can call the same
`business.Service.SetPlan`. Downgrading never deletes data: extra stores keep working, but nothing new can be added
until usage is back under the free limits.

## How it fits together

```
 Electron / Expo / web app ──(1) OAuth 2.0 code + PKCE──▶ Hydra ──login/consent──▶ Kratos sign-in UI
          │                                                  ▲
          └──(2) Authorization: Bearer <access token>──▶ API ─┤ introspect token (Hydra admin)
                                                             ├─ identity traits (Kratos admin)
                                                             ├─ permission checks (OpenFGA)
                                                             └─ Postgres (data + fga_outbox)
```

* **Auth.** The apps get their OAuth settings from `GET /public/auth-config`. They are public clients, so they use
  PKCE and have no secret. Their redirect URIs: desktop `http://127.0.0.1:53682/callback` (loopback, RFC 8252), mobile
  `posapp://callback`, web `http://localhost:5173/callback`. In development the API creates these clients in Hydra on
  start. They are first-party (`skip_consent`), so there is no consent screen. Refresh tokens come from `offline_access`.
* **Users.** The token subject is the Kratos identity ID, which is also the OpenFGA user `user:<id>`. Only verified
  emails are trusted: staff are added by verified email, and `PLATFORM_ADMIN_EMAILS` only applies once the email is verified.
* **Permissions**: one OpenFGA model built from modules ([`api/fga.mod`](api/fga.mod)).
  * [core](api/internal/authz/core.fga):
    * `platform`: admin, support
    * `business`: owner, admin. Only the owner handles billing.
    * `store`: manager, plus `member`, which any role at the location grants.
  * [retail](api/internal/modules/retail/retail.fga): cashier, `can_sell`, `can_refund`…
  * [restaurant](api/internal/modules/restaurant/restaurant.fga): waiter, kitchen, biller, `can_take_orders`,
    `can_cook`, `can_settle`, `can_void`…

  A person can hold several roles at one location, for example waiter and the snacks counter's cashier.

  Role changes are written to `fga_outbox` in the same Postgres transaction as the membership rows. They are applied
  to OpenFGA right after the commit, and retried in the background if that fails.
* **Tills work offline.** Sale and refund IDs are UUIDs made by the client. Resending one returns the first result (HTTP 200
  instead of 201). The apps cache the store catalog and queue sales while offline. Prices and totals are always worked
  out by the server. Money is integer minor units, quantities have up to 3 decimals (kg/l), and tax is in basis points,
  either inclusive or exclusive per business.

## Run it locally

```bash
# 1. Postgres, Kratos (+ sign-in UI on :4455), Hydra, OpenFGA, Mailpit (:8025, verification codes) and the API (:8080)
docker compose -f deploy/docker-compose.yml up -d --build

# 2. Desktop app (Electron) — or `npm run dev:web -w @pos/desktop` for the browser version
npm install
npm run dev -w @pos/desktop

# 3. Mobile app
cd apps/mobile && npm install && npx expo start
```

To make yourself a platform admin (to switch a business to Pro), set `PLATFORM_ADMIN_EMAILS=you@example.com` before
`docker compose up`.

Tests:

```bash
cd api && make test     # unit + HTTP integration tests (needs Postgres; compose has a pos_test database)
cd api && make e2e      # against the running stack: Kratos → Hydra PKCE → API → OpenFGA
```

See [`api/CLAUDE.md`](api/CLAUDE.md) for the API layout and endpoints. The app READMEs cover packaging installers
(Windows nsis, macOS dmg, Linux AppImage/deb) and EAS builds for the stores.

## Production notes

* Set `APP_ENV=production` with fixed `OPENFGA_STORE_ID`/`OPENFGA_MODEL_ID` and `HYDRA_*_CLIENT_ID`. The API refuses
  to start without them. Upload model changes with the `fga` CLI, after the model tests pass (`go test ./internal/modules`, or `fga model test` with `api/fga.mod`).
* Replace every dev secret in `deploy/ory/*` (`SECRETS_*` env vars) and serve Kratos, Hydra and the UI over HTTPS on your domain.
* Hydra's admin API (`:4445`) and Kratos' admin API (`:4434`) must never be public. Only the API talks to them.
