# POS

Point of sale for supermarkets, hypermarkets and small grocery stores. It is a hosted service with native apps:

| Part | Tech | Where |
|---|---|---|
| API (hosted) | Go 1.27, Gin, Postgres (pgx + goose) | [`api/`](api) |
| Sign-in | **Ory Kratos** (identities, sign-up, verification) + **Ory Hydra** (OAuth 2.0 / OIDC for the apps) | [`deploy/ory/`](deploy/ory) |
| Permissions | **OpenFGA** (relationship-based access control) | [`api/internal/authz/model.fga`](api/internal/authz/model.fga) |
| Desktop: Windows, macOS, Linux (+ the same UI as a web app) | Electron + React + Vite | [`apps/desktop/`](apps/desktop) |
| Mobile: Android, iOS | Expo (React Native) | [`apps/mobile/`](apps/mobile) |
| Shared typed API client | TypeScript | [`packages/api-client/`](packages/api-client) |

## Plans

| | Free | Pro |
|---|---|---|
| Stores | 1 | unlimited |
| Active products | 100 at a time (inactive and deleted ones don't count) | unlimited |

Limits are enforced by the API ([`api/internal/plans`](api/internal/plans/plans.go)). The check runs in the same transaction
as the change and locks the business row, so concurrent requests can't go over the limit. Going over answers
`402 {"error":"plan_limit","limit":"stores"|"active_products","max":N}`, and the apps show an "Upgrade to Pro" notice.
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
* **Permissions** ([model](api/internal/authz/model.fga), [tests](api/internal/authz/model.fga.yaml)):
  * `platform`: admin, support
  * `business`: owner, admin. They manage the catalog, stores and staff. Only the owner handles billing.
  * `store`: manager, cashier. Managers handle stock, prices, refunds, reports and cashiers. Cashiers sell and see sales.

  Role changes are written to `fga_outbox` in the same Postgres transaction as the membership rows. They are applied
  to OpenFGA right after the commit, and retried in the background if that fails.
* **Tills work offline.** Sale and refund IDs are UUIDs made by the client. Resending one returns the first result (HTTP 200
  instead of 201). The apps cache the store catalog and queue sales while offline. Prices and totals are always worked
  out by the server. Money is integer minor units, quantities have up to 3 decimals (kg/l), and tax is in basis points,
  either inclusive or exclusive per business.

## Online orders (optional module)

Stores can take Swiggy and Zomato orders through a provider (UrbanPiper today; the module is built so direct
integrations can be added). Turn it on with `ONLINE_ORDERS_ENABLED=true` and `ONLINE_ORDERS_SECRET` (see
[`api/.env.example`](api/.env.example)); with it off, the routes don't exist and the apps hide everything about it.

* **Connect** (Settings → Online orders, owners and admins): choose the platforms, enter the provider's API
  credentials and the store's location ref ID, then paste the webhook URL (shown once) into the provider.
  The **sandbox** provider needs no account: "Simulate order" makes test orders.
* **Online menu** (Online orders → Online menu, managers): list products. Changes go out together about a minute
  later. An item is sold out online when switched off, or when store stock reaches 0 ("Follow stock").
* **Orders** (Online orders, all staff): new orders beep and show a count in the sidebar. Accept (deducts stock),
  Food ready, Picked up, Completed, or Reject/Cancel with a reason (returns stock). Each step is sent to the platform.

The UrbanPiper field names follow its published API but have not been checked against a live account yet: try the
UrbanPiper sandbox (`URBANPIPER_API_URL=https://pos-int.urbanpiper.com`) before going live.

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
  to start without them. Upload model changes with the `fga` CLI, after `fga model test --tests api/internal/authz/model.fga.yaml`.
* Replace every dev secret in `deploy/ory/*` (`SECRETS_*` env vars) and serve Kratos, Hydra and the UI over HTTPS on your domain.
* Hydra's admin API (`:4445`) and Kratos' admin API (`:4434`) must never be public. Only the API talks to them.
