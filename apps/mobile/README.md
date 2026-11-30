# POS mobile (Android + iOS)

Expo (SDK 58, managed workflow, TypeScript, expo-router) app for the till and the back office:
register with camera barcode scanning, offline sales queue, products, inventory, sales/refunds,
daily report, stores/staff/plan settings.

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
app/                     expo-router routes
  _layout.tsx            providers + auth/onboarding/store guards (Stack.Protected)
  sign-in.tsx            OAuth sign-in
  onboarding.tsx         create business + first store
  stores.tsx             store picker (choice remembered in AsyncStorage)
  plans.tsx              Free vs Pro comparison
  receipt.tsx            receipt after checkout (share as PDF/text, print)
  (main)/_layout.tsx     tabs; role-based (cashier: Register+Sales, manager: +Inventory+Reports, owner/admin: all)
  (main)/index.tsx       Register: scan/search, cart, discounts, pay sheet (split, cash tendered/change)
  (main)/sales/          sales list (+ pending offline sales), detail, refund
  (main)/products/       products list/search/active toggle, create/edit (scan into barcode field)
  (main)/inventory.tsx   stock list, low-stock filter, adjustments, reorder level, movements
  (main)/reports.tsx     daily report
  (main)/settings.tsx    plan usage, stores (+add), staff, sign out
src/
  auth.ts                Hydra PKCE, token storage/refresh
  api.ts                 PosClient instance
  session.tsx            /me, current store/business/role
  outbox.ts              persistent offline sales queue + background retry
  catalogCache.ts        offline catalog (AsyncStorage)
  cart.ts, receipt.ts    cart maths (estimateLine), receipt text/HTML
```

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
npx expo export --platform android --output-dir /tmp/pos-export   # proves Metro resolves @pos/api-client
```
