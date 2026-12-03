# POS mobile (Android + iOS)

Expo (SDK 58, managed workflow, TypeScript, expo-router) app for the businesses on the platform. Like the API it
is **modular**: a core (sign-in, businesses, locations, staff, plan, modules on/off) plus one folder per industry
module, shown only when the module is on for the business and the user's roles allow it:

- **retail** — register with camera barcode scanning (packs, scale labels, variants), customers and on-account,
  held bills, offline sales queue, products, inventory (expiry, counts, incoming transfers, goods received, reorder),
  sales with refunds and exchanges, tax invoices as text/PDF, daily report
- **restaurant** ("Restaurant / Hotel" — a hotel in the South Asian sense, an eatery) — tables (floor by area, guests,
  takeaway / delivery), order screen (menu with veg/non-veg marks and availability, notes, send KOTs, bill with
  discount, split payments with change, void, move table, cancel), kitchen display (KOTs by station, age timers),
  Swiggy/Zomato orders, ingredient stock + dish on/off (locked when head office's chain rules say so), refunds by
  item or amount, day report. Menu and recipe editing is desktop-only.
- **core reports** — sales and tax, and the accountant's files (sales CSV, Tally XML, journal CSV, GSTR-1 JSON)
  fetched with the token, written with `expo-file-system` and shared with `expo-sharing` (`src/share.ts`).

This is a **standalone npm project** (it is deliberately *not* part of the root npm workspace,
so its React / React Native versions never clash with the Electron app). It uses the shared
typed API client from `packages/api-client` without copying it:

- `package.json`: `"@pos/api-client": "file:../../packages/api-client"` (npm symlinks it into `node_modules`)
- `metro.config.js`: adds `packages/api-client` to `watchFolders`, resolves it via `extraNodeModules`,
  and makes its imports resolve from this app's `node_modules`
- `tsconfig.json`: `paths` maps `@pos/api-client` to the TS sources

## Run it

```sh
cd apps/mobile
npm install
npm start                 # Metro; press a / i, or scan the QR code
```

Sign-in uses OAuth with the custom scheme `posapp://`. A **development build** (dev client) gets
that scheme; Expo Go does not. Two options:

- **Dev client (recommended):** `npm run build:dev:android` / `npm run build:dev:ios` (EAS), install it,
  then `npm run start:dev-client`. Or build locally with `npx expo run:android` / `npx expo run:ios`
  (this generates `android/` and `ios/` locally; they are git-ignored, never commit them).
- **Expo Go:** works for everything, but the app then uses a redirect URI like
  `exp://192.168.1.10:8081/--/callback`. Register that exact URI on the Hydra client as well (dev only).

The camera scanner needs a real device (simulators have no camera); manual search/barcode entry works everywhere.

## Environment variables

| Variable | Default | |
| --- | --- | --- |
| `EXPO_PUBLIC_API_URL` | `http://10.0.2.2:8080` on Android (emulator → host), `http://localhost:8080` otherwise | Base URL of the POS API. On a physical device use your machine's LAN IP. Inlined at bundle time; set per profile in `eas.json`. |

Example: `EXPO_PUBLIC_API_URL=http://192.168.1.10:8080 npm start`

Release builds should use HTTPS (Android blocks cleartext HTTP in release builds by default).

## Auth (Ory Hydra + Kratos)

The app reads `GET {API}/public/auth-config` and uses `clients.mobile.clientId` / `redirectUri`,
the Hydra endpoints and scopes from it (it always adds `openid` and `offline_access`).
Flow: Authorization Code + PKCE in the system browser (`expo-auth-session`), public client (no secret).
The refresh token is kept in `expo-secure-store`; the access token only in memory. It is refreshed when it
expires and on any 401. Refresh tokens are rotated (Hydra default). Sign-out revokes the refresh token and
calls Hydra's end-session endpoint.

Register the mobile client in Hydra, for example:

```sh
hydra create oauth2-client \
  --name "POS mobile" \
  --token-endpoint-auth-method none \
  --grant-type authorization_code,refresh_token \
  --response-type code \
  --scope openid,offline_access,email,profile \
  --redirect-uri posapp://callback \
  --post-logout-callback posapp://callback
```

(add `exp://<your-ip>:8081/--/callback` to both lists while developing in Expo Go).

## Builds (EAS)

`eas.json` has three profiles:

- `development` — dev client, internal distribution (Android APK, iOS simulator build)
- `preview` — internal distribution, release build, staging API
- `production` — store builds, auto-incremented build numbers

```sh
npm i -g eas-cli && eas login
eas init                     # once: links the project and writes extra.eas.projectId
npm run build:preview        # or build:production, build:dev:android, build:dev:ios
eas submit -p android|ios    # upload to Play Console / App Store Connect
```

Bundle id / package is the placeholder `com.pos.app` (in `app.json`); change it before the first store build.
Set the real API URLs in `eas.json` (`env.EXPO_PUBLIC_API_URL`).

## What's where

```
app/                          expo-router routes (thin files; screens live in src/)
  _layout.tsx                 providers + auth/onboarding/store guards (Stack.Protected), starts module services
  sign-in.tsx                 OAuth sign-in
  onboarding.tsx              create business (kind of business = modules, from GET /public/modules) + first location
  stores.tsx                  location picker (choice remembered in AsyncStorage)
  plans.tsx                   plan comparison (limits listed generically, names from /public/modules)
  receipt.tsx                 → retail ReceiptScreen (modal after checkout)
  (main)/_layout.tsx          tabs built from the module registry; hidden tabs get href: null
  (main)/index.tsx            redirects to the user's first visible tab
  (main)/settings.tsx         core: plan limits, modules on/off, locations, staff (several roles each)
  (main)/register.tsx, sales/, products/, inventory/, reports.tsx      → src/modules/retail/screens
  (main)/tables, orders, online, kitchen, stock, restaurant-report .tsx   → src/modules/restaurant/screens
  restaurant-order/[id].tsx   → restaurant OrderScreen (full-screen order on phones; tablets show it as a pane)
src/
  modules/registry.ts         the module registry (pure TS, unit-tested in test/registry.test.ts)
  modules/types.ts            AppModule / TabDef
  modules/services.ts         per-module background work (retail: offline sales outbox)
  modules/retail/             module.ts (tabs + roles), screens/, outbox, catalogCache, cart, receipt, PaySheet
  modules/restaurant/         module.ts, screens/, OrderView (order + menu), components (sheets), menu cache, util (polling, labels)
  modules/availability.ts     tabs the server doesn't offer (404), e.g. Online when online ordering is off
  moduleInfo.ts               GET /public/modules, cached: limit names, role names/descriptions
  auth.ts                     Hydra PKCE, token storage/refresh
  api.ts                      PosClient instance (core calls on api, modules on api.retail / api.restaurant)
  session.tsx                 /me, current location/business, the user's roles there, enabled modules
  roles.ts                    hasRole / rolesOf helpers
  ui.tsx, theme.ts, format.ts, errors.ts, Prompt.tsx, Scanner.tsx, UpgradeNotice.tsx   shared building blocks
```

## Core screens

The "Today" tab is the owner dashboard (managers and owners). Settings → Business opens the core screens under
`app/core/`: customers (statement, dues, points), suppliers, shift (X/Z, cash in/out with a manager's PIN),
reports, audit log, vouchers, tax and legal details and the approval PIN. The header shows whether you have a
shift open. Modules take UPI QR / card terminal payments with `src/TakePayment.tsx`
(a UPI provider's QR code, chosen in the desktop's Settings → Payments, is shown as a picture and finishes by itself).

## Modules, tabs and roles

`src/modules/registry.ts` lists the modules (`retail`, `restaurant`, plus `core` for Settings). Each module declares its
tabs: the route name under `app/(main)/`, title, icon, and the **store roles** that see it. The tab layout declares
every tab of every module and hides (`href: null`) those whose module is off for the business (`business.modules`)
or that none of the user's roles allow, or that the server doesn't offer (`src/modules/availability.ts`: Online is
hidden when the server answers 404 because online ordering is off). Business owners/admins see every tab of every
enabled module. Roles are a union: someone who is both waiter and cashier gets Register + Sales + Tables + Orders.

| Role | Tabs |
| --- | --- |
| owner / admin (business) | everything of the enabled modules + Settings |
| manager | everything in the store (not the business-wide product catalog; incl. Stock and Day report) + Settings |
| cashier | Register, Sales |
| waiter | Tables, Orders |
| biller (billing counter) | Tables, Orders, Online |
| kitchen | Kitchen |

The server still checks every call (OpenFGA); hiding tabs is only for a clean app. Screens can check
`hasRole(roles, "manager")` (e.g. refunds, voiding sent dishes, cancelling orders; bill discounts need biller or manager).

### Restaurant on the device

- Tables refresh every 10 s, Orders every 10 s, Kitchen and Online every 5 s (only while the screen is focused and the
  app is in the foreground). The kitchen screen keeps the display awake (`expo-keep-awake`) and vibrates on new
  tickets; Online vibrates on new orders.
- Dishes tapped on the order screen are saved to the order after a short pause, on Send, and when leaving the screen;
  the server computes prices and totals. Restaurant screens need a connection (no offline queue).

## Adding a module

1. `src/modules/<id>/module.ts`: export an `AppModule` (`id` = the server's module id, `name`, `kind` and `blurb` for
   onboarding, `tabs` with route names and roles). Put its screens in `src/modules/<id>/screens/`.
2. Add it to `modules` in `src/modules/registry.ts` (order = tab order) and add its roles to `test/registry.test.ts`.
3. Add thin route files under `app/(main)/` with the tab names you declared, e.g.
   `app/(main)/fitting.tsx` → `export { FittingScreen as default } from "../../src/modules/<id>/screens/FittingScreen";`
   (a folder with `_layout.tsx` for a stack; set `ownHeader: true` on that tab).
4. Background work (sync queues…): add a start function in `src/modules/services.ts`.
5. Use `api.<id>.*` from `@pos/api-client`. Plan limits (`"<id>.<what>"`) and role names come from
   `GET /public/modules` and need no app change. Onboarding offers the module once the server lists it and the app has
   it in the registry.

## Offline behaviour

- The store catalog is cached on the device and refreshed when the register opens (and every 5 minutes on focus).
- If a sale can't reach the server (no connection, or no definitive API answer), it is saved in a persistent
  outbox with its client-generated UUID and a provisional receipt is shown. The outbox is retried on reconnect,
  when the app returns to the foreground and every 30 s; the header shows "N pending sync". Re-sending is
  idempotent on the server. Sales the server rejects (e.g. a product was deleted) are kept and shown in
  Sales → Pending sync, where they can be retried or discarded.
- The last `/me` is cached so the register keeps working after an offline app restart.

## Checks

```sh
npm run typecheck
npm test                  # registry/role unit tests (tsc + node --test)
npx expo export --platform android --output-dir /tmp/pos-export   # proves Metro resolves @pos/api-client
```
