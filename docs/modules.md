# Modules: how the platform is extended

The platform has a small **core** and any number of **modules**. The core knows about people, businesses,
locations, staff, plans and permissions, and nothing about any industry. Each industry is a module:

| Module | For | Store roles it adds | Plan limits it adds |
|---|---|---|---|
| `retail` | supermarkets, hypermarkets, groceries, shops (implements `Reporter`, `DocumentFinder` and `Alerter`) | cashier | `retail.active_products` (Free: 100) |
| `restaurant` | restaurants ("hotels"), cafés, cloud kitchens; Swiggy and Zomato orders (implements `Reporter` and `DocumentFinder`: bills and credit notes; `Alerter`) | waiter, kitchen, biller | `restaurant.menu_items` (Free: 100) |

A business turns on the modules it uses (`business_modules`). A restaurant with a packaged-snacks counter runs
`restaurant` and `retail` in the same outlet, and one person can hold several roles there (waiter and cashier). A module that is
off for a business answers 404 on all its routes, and its roles can't be given. Turning a module off keeps its
data, and turning it back on brings everything back.

## What the core gives a module

| Need | Core piece |
|---|---|
| Who is calling | `auth.UserFrom(c)` (Kratos identity, from a Hydra token) |
| Tenancy | `businesses`, `stores` (a location: shop, branch, restaurant outlet), `users` tables to reference |
| Permission checks | `biz.RequireBusiness(ctx, user, relation, bid)` / `biz.RequireStore(ctx, user, relation, sid)`: 404 if the caller can't see it, 403 if they can see it but not do this |
| Chain controls | Business relation `can_manage_chain` (`authz.CanManageChain`, owner/admin) is head office. A module keeps its own chain rules (what a location may change: prices, menus, promotions) in its own tables, enforces them on the server (422 with the field, or 403) for everyone else, and lets head office through; price zones are module tables too (a zone references core `stores`) |
| Business settings | `biz.Settings(ctx, q, bid)`: currency, tax-inclusive prices, plan |
| Plan limits | `biz.CheckLimit(ctx, tx, bid, "mymodule.things", count)`: locks the business row, 402 `plan_limit` when full |
| Money maths | `money.Tax`, `money.DivRound` (integer minor units, basis points, half away from zero) |
| Quantities | `qty.ToMilli`, `qty.Amount` (decimal quantities as thousandths) |
| Errors | `apperr.Invalidf(field, msg)` 422, `&apperr.Conflict{}` 409, `apperr.ErrNotFound` 404; `apperr.Reply(c, status, v, err)` |
| Paging | `business.Paging(c)` |
| Growth (loyalty, vouchers, messages, e-invoices, card/UPI) | the helpers below, all on `*business.Service` |

## Growth helpers: what a module calls when it takes money

Every helper that takes a `pgx.Tx` runs **inside the module's own sale/refund transaction**, so the sale and the points,
voucher or payment-intent change commit or roll back together. Errors are `apperr` kinds (422 with a `field`,
409 conflict); return them unchanged so the till shows the message.

**Payment methods.** Besides `cash`, `card`, `upi`, `other` and `account`, a module that accepts them adds
`points` and `voucher` (client: `GrowthPaymentMethod`). Record every payment with `RecordPayment` as before.

| Payment line | In the sale's transaction | On a refund of it |
|---|---|---|
| `points` (amount in money) | `n, err := biz.RedeemPoints(ctx, tx, bid, customerID, amount, business.PointsEntry{StoreID, UserID, RefModule, RefID: saleID, RefNo})` — amount must be whole points (`LoyaltySettings.PointValue`), ≥ `MinRedeem`; 409 `points` when short | `biz.RefundPoints(ctx, tx, bid, customerID, business.PointsRefund{OrigRefID: saleID, Redeemed: refundedPointsMoney, Spend: refundedSpend, PointsEntry: {…RefID: refundID}})` |
| `voucher` (+ `voucherCode`) | `v, err := biz.RedeemVoucher(ctx, tx, bid, code, amount, business.VoucherUse{StoreID, UserID, RefModule, RefID, RefNo})` — 422 `voucherCode` unknown; 409 `voucherCode` void/expired/not enough | `biz.RefundToVoucher(ctx, tx, bid, code, amount, use)` |
| `card` / `upi` taken on a terminal or dynamic QR (+ `intentId`) | `err := biz.UsePaymentIntent(ctx, tx, storeID, intentID, method, amount, "<module>:<saleID>")` — checks store, method, amount, status succeeded, not used by another sale (same `usedBy` again is fine) | money goes back the usual way (cash/card reversal) |
| refund as store credit | — | `v, err := biz.IssueStoreCredit(ctx, tx, bid, amount, business.StoreCredit{CustomerID, ValidDays, VoucherUse{…RefID: refundID}})`; record the refund payment as method `voucher` with `v.Code` (print it) |

**Earning points.** After the payments, if the sale has a customer: `earned, err := biz.EarnPoints(ctx, tx, bid,
customerID, spend, business.PointsEntry{…RefID: saleID})` where `spend` is what was paid *without* the `points` and
`voucher` parts. It returns 0 when loyalty is off. On a refund, pass the refunded spend as `PointsRefund.Spend`
(it takes back that share of the points earned on `OrigRefID`, never below zero).

**After the commit** (these call outside services, so never inside the transaction):

* `rec, err := biz.SendReceipt(ctx, business.ReceiptMessage{StoreID, UserID, CustomerID, RefModule, RefID, RefNo,
  Total, Link, Auto: true})` sends the bill by WhatsApp/SMS when the business turned on automatic bills and the
  customer opted in (otherwise `rec.Status == "skipped"`). The till's "Send bill" button uses
  `POST /stores/:sid/messages/receipt` (client `sendReceipt`), which can also send to a walk-in's phone on request.
* `e, err := biz.RegisterEInvoice(ctx, storeID, userID, doc)` with the sale's or refund's `module.Document`
  returns the e-invoice (India IRN + signed QR for B2B; Saudi ZATCA QR for every invoice), or `nil` when none is
  needed. Print `e.IRN`, `e.AckNo` and `e.SignedQR` as a QR code on the invoice. A GSP refusal is saved as
  `status: "failed"` (not an error); calling again retries. Reprints use `biz.EInvoiceFor(ctx, q, bid, module, docID)`.
  Implement the optional `module.DocumentFinder` (`Document(ctx, q, businessID, id)`) so the core can find one
  document without a date range (the till's "Generate e-invoice" button: `POST /stores/:sid/einvoices`).

**Settings** a module may read: `g, err := biz.Growth(ctx, q, bid)` (or the client's
`growthSettings`): `Loyalty` (to offer "Pay with points"), `Payments.UPIVPA` or `Payments.UPIProvider` / `Payments.Terminals` (to offer QR and
terminal buttons; the client's `hasUpiQr(g.payments)` and `hasCardTerminal(g.payments, storeId)`), `Messaging.AutoReceipt`.

**Apps.** Desktop: `components/TakePayment.tsx` (`<TakePayment method="upi"|"card" amount refModule refId refNo
onPaid={(intent) => …intentId: intent.id} onClose />`), `lib/hardware/print.ts` (`printReceiptDoc(doc, html,
{cash})`, `printKitchenDoc(station, doc, html)`, `openDrawer()`; `doc` is a `PrintDoc` from
`lib/hardware/escpos.ts`, `html` the existing HTML layout used as the fallback), `lib/hardware/display.ts`
(`showOnCustomerDisplay({storeName, currency, lines, total, message, qr})` when the cart changes, `null` to clear)
and `lib/hardware/scale.ts` (`watchScale(baudRate, onWeight)`, `deviceConfig().scale.enabled`). Mobile:
`src/TakePayment.tsx` (same props plus `visible`) and `src/QrView.tsx`.

## Dashboard alerts (`module.Alerter`)

Optional, like `Reporter`: `Alerts(ctx, q, module.AlertFilter{BusinessID, StoreIDs, Now}) ([]module.Alert, error)`
lists what needs the owner's attention, one `Alert` per store and kind: `Module`, `Kind` (stable key), `Severity`
(`module.SeverityCritical` | `SeverityWarning` | `SeverityInfo`), `StoreID`, `Title`, `Detail` (a few names),
`Count` and `Target` (`"<module>.<screen>"`, which the apps map to a screen). The core adds its own (customers over
their credit limit or with dues unpaid for 30 days, shifts closed with a cash difference, five or more refunds and
voids at a store today), fills in `StoreName`, sorts by severity and serves them at `GET /businesses/:bid/alerts`
(`storeId`; `can_view_reports`). `module.Querier` gives one row, so build the rows with `json_agg` and decode them
with `module.AlertRows`; `module.AlertNames` writes "Milk, Bread and 4 more". Retail: low stock against the reorder
level, expired and near-expiry batches, transfers to receive. Restaurant: ingredients at or below their reorder
level, indents for a central kitchen, kitchen transfers to receive.

## Adding a module (example: `fashion` for clothing stores)

1. **Package** `api/internal/modules/fashion/`, with a `module.go` that implements `module.Module` and
   `Wire(pool, biz)`:
   ```go
   var Info = module.Info{
       ID: "fashion", Name: "Fashion", Description: "Clothing stores: styles in sizes and colours, alterations…",
       Roles:  []module.Role{{ID: "stylist", Name: "Stylist", Description: "Sells and books alterations"}},
       Limits: []module.Limit{{Key: "fashion.styles", Name: "Styles", Max: map[plans.ID]*int{plans.Free: plans.Ptr(50)}}},
   }
   ```
   * The ID is lower-case letters and digits. A few IDs are reserved because the core uses them as path segments: `core`, `modules`, `members`, `stores`, `plan`, `public`, `platform`, `customers`, `suppliers`, `shifts`, `pin`, `audit`, `reports`, `settings`, `vouchers`, `messages`, `einvoices`, `exports`, `payments`.
   * Role IDs must be unique across all modules, and every role must be a relation on `store` in your FGA file. A test checks both.
   * Limit keys start with `<id>.`.
2. **Migrations** in `migrations/00001_init.sql` (goose, with a Down). Prefix every table with the module ID
   (`fashion_styles`…). Reference only core tables (`businesses`, `stores`, `users`) and your own; never another
   module's. Versions are kept in `goose_db_version_fashion`, so number your files from 00001. Never edit a
   migration once it has been applied.
3. **Permissions** in `fashion.fga`:
   ```
   module fashion

   extend type business
     relations
       define can_manage_styles: owner or admin

   extend type store
     relations
       define stylist: [user]
       define can_sell_fashion: stylist or manager or owner from business or admin from business
   ```
   Name your relations so they don't clash with other modules. Write tests in `fashion.fga.yaml` (same format as
   `internal/modules/restaurant/restaurant.fga.yaml`) and add the file to `api/fga.mod`. `go test ./internal/modules` runs
   every module's model tests against the combined model.
4. **Routes**: in `Routes(r module.Routes)`, register on `r.Business` (mounted at `/businesses/:bid/fashion`) and
   `r.Store` (mounted at `/stores/:sid/fashion`). Every handler checks its permission with
   `biz.RequireStore`/`RequireBusiness` and scopes every query by the business or store ID.
   Optional hooks:
   * `PublicRoutes(module.PublicRoutes)` for webhooks under `/public/fashion` (each route authenticates itself).
   * `Run(ctx)` for background work (queues, sync).

   The restaurant module uses both for online orders.
5. **Usage**: `Usage(ctx, q, bid)` returns the counts your limits measure, for example `{"fashion.styles": 37}`.
6. **Register** the module in `api/internal/modules/modules.go` (`Available`). Servers can offer a subset with
   `MODULES=retail,restaurant`.
7. **Tests**: HTTP tests in `api/internal/apitest/` (see `restaurant_test.go`). `setup(t)` already wires every module.
8. **Client**: in `packages/api-client/src`, add `fashion-types.ts` and `fashion.ts` (a `FashionClient` over
   `/businesses/:bid/fashion` and `/stores/:sid/fashion`), put it on `PosClient` as `client.fashion`, and extend
   `ModuleId`, `StoreRole` and `LimitKey`.
9. **Apps**: add `src/modules/fashion/` in the desktop and mobile apps, with its screens and its entry in the app
   module registry (nav items, which roles see them). See the "Adding a module" section of each app's README.

What a module must **not** do:
* Write to core tables. Staff, stores, plans and modules go through the core's endpoints.
* Read another module's tables. If two modules need to share something, move it into the core first.
* Write to OpenFGA directly. Core staff changes use `authz.Enqueue` inside the transaction. A module that needs its
  own tuples (say, per-object sharing) does the same and calls the outbox's `Flush` after the commit.

## How it runs

```
start ─▶ modules.Select(MODULES) ─▶ registry (unique IDs, roles, limit keys)
      ─▶ db.Open: core migrations, then each module's (own version table)
      ─▶ authz.BuildModel(core.fga + each <id>.fga) ─▶ OpenFGA (uploaded when changed)
      ─▶ business.Service (core) ─▶ each module's Wire(pool, biz)
      ─▶ router: core routes + each module under /businesses/:bid/<id> and /stores/:sid/<id>, behind a
         "module is on for this business" gate; modules' public routes under /public/<id>
      ─▶ each Runner module's Run(ctx) (background work)
```
