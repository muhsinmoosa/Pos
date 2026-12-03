# @pos/desktop — POS desktop & web app

One app for every kind of business on the platform: the core (sign-in, businesses, locations, staff, plans) plus
industry modules — `retail` (supermarket/grocery till) and `restaurant` (restaurants, called "hotels" in South Asia:
tables, KOT, kitchen display, bills, recipes, Swiggy/Zomato) today. A business turns modules
on (`business.modules`); the app shows only the screens of those modules that the user's roles allow.

Electron + Vite + React 18 + TypeScript. The same renderer runs inside Electron (Windows, macOS, Linux)
and as a plain web app hosted with the API server. The API contract is `@pos/api-client` (`packages/api-client`).

## Run in development

```bash
# from the repo root, once
npm install

# Electron app (Vite dev server on http://localhost:5173 + Electron pointed at it)
npm run dev -w @pos/desktop          # or: npm run desktop:dev

# Web app only, in a browser
npm run dev:web -w @pos/desktop      # http://localhost:5173
```

The API must be running (default `http://localhost:8080`) and expose `GET /public/auth-config`.

## Build

```bash
npm run typecheck -w @pos/desktop    # renderer + main/preload type checks
npm run build -w @pos/desktop        # renderer → dist/renderer, main/preload → dist/electron
npm run build:web -w @pos/desktop    # web build → dist/web (static files; host with the server)
npm run start -w @pos/desktop        # run the built Electron app
```

The web build is static (`index.html` + `assets/`), uses relative asset paths and a `HashRouter`, so it can be
served from any path. The server must serve `index.html` for the OAuth callback path (`/callback`) as well.

## Package installers

Uses electron-builder (`electron-builder.yml`); output goes to `release/`. Build each OS on that OS
(or in CI on the matching runner):

```bash
npm run package:win   -w @pos/desktop   # NSIS installer (.exe)
npm run package:mac   -w @pos/desktop   # .dmg (x64 + arm64); sign/notarize via CSC_LINK / APPLE_ID env vars
npm run package:linux -w @pos/desktop   # AppImage + .deb
```

Put app icons in `build/` (`icon.ico`, `icon.icns`, `icon.png` 512×512) before shipping.

## Environment variables

| Variable | Where | Default | Purpose |
| --- | --- | --- | --- |
| `VITE_API_URL` | build time (renderer) | `http://localhost:8080` | API base URL. Set it when building: `VITE_API_URL=https://api.example.com npm run build`. |
| `VITE_DEV_SERVER_URL` | Electron main (set by `npm run dev`) | – | Load the renderer from the Vite dev server instead of `dist/renderer`. |

Put build-time values in `.env.production` / `.env.web` (`--mode web` for `build:web`) if you prefer files.

## Sign-in (OAuth 2.0 / OIDC via Ory Hydra + Kratos)

Settings come from `GET {API}/public/auth-config`. Both clients are **public** clients using
Authorization Code + PKCE (S256) with scopes `openid offline_access pos`.

**Desktop (`clients.desktop`)** — RFC 8252 loopback flow, all in the Electron main process:

1. Main starts a one-shot HTTP server on `127.0.0.1:53682`, opens the system browser at the authorization URL.
2. Hydra redirects to `http://127.0.0.1:53682/callback?code=…&state=…`; main checks `state` and exchanges the code
   at the token endpoint (no client secret).
3. The refresh token is encrypted with Electron `safeStorage` (OS keychain) into `session.bin` in the app's
   userData folder and never sent to the renderer; the renderer only gets short-lived access tokens.
   On Linux without a secret service the session is kept in memory only (sign in again after restart).
4. Sign-out revokes the refresh token and opens Hydra's end-session URL so the next cashier must log in.

Register in Hydra for the desktop client:

- `redirect_uris`: `http://127.0.0.1:53682/callback`
- `post_logout_redirect_uris`: `http://127.0.0.1:53682/logout`
- `token_endpoint_auth_method: none`, grant types `authorization_code refresh_token`, response type `code`,
  scope `openid offline_access pos`

Port 53682 must be free on the till; the app is single-instance so two windows never compete for it.

**Web (`clients.web`)** — browser redirect flow. Tokens are kept in `sessionStorage` (per tab).
Register `redirect_uris: http://localhost:5173/callback` (plus the production URL, e.g. `https://pos.example.com/callback`)
and `post_logout_redirect_uris: http://localhost:5173/`. Hydra must allow CORS from the web origin for the token
and revocation endpoints (`serve.public.cors`).

Both implementations sit behind `src/auth` (`AuthProvider` interface: `init`, `signIn`, `refresh`, `signOut`).

## Offline behaviour (retail)

- The store catalog is cached in IndexedDB and refreshed every minute with `updatedSince` (full reload every 30 min).
- If a sale can't reach the server (network error, 5xx, 401), the `SaleInput` — whose `id` is a client UUID and is
  idempotent on the server — goes to a persistent outbox (localStorage) and is retried every 20 s and when the
  machine comes back online. The top bar shows “N sales pending sync”. 4xx rejections are not retried; they are
  shown as failed for a manager to review.
- After a restart with no network, a till that was signed in opens with the cached account and catalog.

## Keyboard (Register)

`F2` focus search · `Enter` add scanned/selected item · `qty*code` (e.g. `1.25*2000011`) add a quantity ·
`↑/↓` select line · `+/−` change quantity · `Del` remove line · `F9` pay · `Esc` clear search, then cart ·
in Pay: `Alt+1..4` method, `Enter` complete.

## Keyboard (restaurant order screen)

`F2` focus the dish box · short code + `Enter` adds a dish (`CB`), `qty*code` adds several (`2*CB`); a name search
picks the highlighted dish (`↑/↓`) · `F8` send KOT · `F9` bill · `Esc` clear the dish box · in Pay: `Alt+1..4` method,
`Enter` take the payment.

## Printers and devices

Settings → Devices is saved per computer. Receipts and kitchen tickets print as ESC/POS to a network printer
(raw TCP, port 9100) or a system printer, or as HTML through the system print dialog (the fallback, and the only
option in the browser). System printers get the bytes untouched: a CUPS raw queue (`lp -o raw`) on Linux/macOS, and on
Windows the spooler's RAW data type through `winspool.drv` (`electron/winprint.ts`: a PowerShell `Add-Type` script run
with `execFile`, no native module; the printer name and a temp file reach it as environment variables, and only
printers in the installed list are accepted). Windows USB printers need a driver that passes raw data (the maker's
ESC/POS driver or "Generic / Text Only"). `npm test` runs the main process's unit tests (`electron/*.test.ts`); the
Windows path itself is checked only on a Windows till. The cash drawer opens
through the receipt printer. The customer display is a second window, full screen on a second monitor
(`#/customer-display`; a `BroadcastChannel` in the browser). The scale is read with Web Serial (Chromium's own
serial support, so no native module); the main process picks the configured port in `select-serial-port`.
Modules print through `src/lib/hardware/print.ts` and take UPI/card payments with `components/TakePayment.tsx`.
Card terminals are set up in Settings → Payments (provider accounts and terminals per store); when a store has
several, the till asks once which one is at its counter and remembers it on this computer. Settings → Payments also
chooses who confirms a UPI QR payment: the cashier, or a provider (Razorpay), whose QR picture the till shows (as a
`data:` image, so the content-security policy stays `img-src 'self' data:`) and which ends the payment by itself.

## Modules and roles

`src/modules/registry.ts` lists the app modules (`MODULES`). Each is an `AppModule` (`src/modules/types.ts`):

| Field | Purpose |
| --- | --- |
| `id`, `name` | Server module id (as in `business.modules`) and the sidebar group heading. |
| `location` | What a store is called (`store`, `outlet`); the shell uses it when all turned-on modules agree. |
| `pages` | Routes: `path`, `element`, optional `nav: { label, icon }`, and access (`roles`, `adminOnly`). |
| `settings` | Optional extra Settings tab (owners/admins) while the module is on. |
| `onboarding` | Choice card (title, icon, blurb) in onboarding and Settings → Modules. |
| `TopbarStatus`, `signOutWarning` | Optional top-bar widget and sign-out check (retail: sales outbox). |

The shell (`App.tsx`, `components/Layout.tsx`, `pages/Settings.tsx`, `pages/Onboarding.tsx`) knows nothing
module-specific: it builds routes and nav with `visiblePages(business.modules, can)`. Access rules (`canAccess`):

- business owners/admins see every page of the turned-on modules (and Settings);
- store **managers** see every page except `adminOnly` ones (business-wide catalogs);
- other store roles see pages that list their role; a person with several roles sees the union.

| Module | Page | Who |
| --- | --- | --- |
| retail | Register (customers, quotes, held bills, packs, scale labels, variants), Sales (refunds, exchanges, invoices), Stock counts | cashier, manager, owner/admin |
| retail | Inventory (batches, expiry; store price locked by chain rules), Transfers, Purchasing (orders, goods received, returns, reorder), Reports, Store promotions | manager, owner/admin |
| retail | Products (packs, variants, labels), Promotions & price lists (every store or one), Retail settings tab (with chain controls and price zones) | owner/admin |
| restaurant | Floor, Orders, Online orders (+ the order screen) | waiter, biller, manager, owner/admin |
| restaurant | Kitchen display | kitchen, manager, owner/admin |
| restaurant | Stock (ingredients, dish availability, tables), Reports, Online settings | manager, owner/admin (online connections: owner/admin) |
| restaurant | Menu & recipes (dishes, categories, ingredients), Restaurant chain settings tab (chain controls, price zones) | owner/admin |

Inside the restaurant screens the server's finer rules are mirrored (`useOutlet().perm`): only billers and managers
take payments, give discounts and reopen bills; only managers void items already sent to the kitchen and cancel orders.

Role names, role descriptions and plan-limit names come from `GET /public/modules` (`src/lib/moduleCatalog.ts`,
cached for offline start-up). Plan limits are maps keyed by limit key (`stores`, `retail.active_products`,
`restaurant.menu_items`); `UsageBadge` / `LimitNotice` / `UpgradeNotice` (`components/Notices.tsx`) take any key.

### Adding a module

Example: a clothing store module whose server id is `clothing`.

1. Create `src/modules/clothing/` with its screens (use `api.clothing.*` once `@pos/api-client` has it) and an
   `index.tsx` exporting the module:

   ```tsx
   export const clothingModule: AppModule = {
     id: "clothing",
     name: "Clothing",
     location: { one: "store", many: "stores" },
     pages: [
       { path: "clothing/pos", element: <ClothingPos />, nav: { label: "Sell", icon: "👕" }, roles: ["cashier"] },
       { path: "clothing/sizes", element: <SizeCharts />, nav: { label: "Size charts", icon: "📏" } }, // managers+
     ],
     onboarding: { title: "Clothing store", icon: "👗", blurb: "Sizes and colours, alterations, exchanges." },
   };
   ```
2. Add it to `MODULES` in `src/modules/registry.ts` — that one line is all the shell needs.

Paths are app-wide, so prefix them with the module id. Roles named in `roles` are the server's store role ids
(`GET /public/modules`); its staff screen offers them automatically once the module is on.

## Layout

```
electron/        main.ts (window, IPC), preload.ts (window.pos bridge), oauth.ts, loopback.ts, pkce.ts,
                 tokenStore.ts (safeStorage), print.ts (hidden-window printing), bridge.d.ts (bridge types)
scripts/         dev.mjs (Vite + Electron dev runner), build-electron.mjs (esbuild for main/preload)
src/auth/        AuthProvider interface, Electron + web implementations, React context
src/lib/         api client, session/roles, module catalog (names from the server), formatting, receipts/printing
src/offline/     IndexedDB key-value store
src/components/  shell (Layout), modal, notices (errors, plan limits), pager, receipt view
src/pages/       core screens: Settings (locations, staff, business, modules, plan), Onboarding, SignIn
src/modules/     registry.ts, types.ts and one folder per module:
  retail/        Register, Pay, Products, Inventory, Sales, Reports, offline catalog cache, sales outbox
  restaurant/    Floor (tables by area), order screen (menu + short codes, KOT groups, bill with GST by rate, split
                 payments), Kitchen display, Orders, Online orders board + Online settings (Swiggy/Zomato), Menu &
                 recipes (food cost), Stock (ingredients, dish switches, tables), daily report; bill/KOT printing
```
