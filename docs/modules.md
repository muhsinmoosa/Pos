# Modules: how the platform is extended

The platform has a small **core** and any number of **modules**. The core knows about people, businesses,
locations, staff, plans and permissions, and nothing about any industry. Each industry is a module:

| Module | For | Store roles it adds | Plan limits it adds |
|---|---|---|---|
| `retail` | supermarkets, hypermarkets, groceries, shops | cashier | `retail.active_products` (Free: 100) |
| `restaurant` | restaurants ("hotels"), cafés, cloud kitchens; Swiggy and Zomato orders | waiter, kitchen, biller | `restaurant.menu_items` (Free: 100) |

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
| Business settings | `biz.Settings(ctx, q, bid)`: currency, tax-inclusive prices, plan |
| Plan limits | `biz.CheckLimit(ctx, tx, bid, "mymodule.things", count)`: locks the business row, 402 `plan_limit` when full |
| Money maths | `money.Tax`, `money.DivRound` (integer minor units, basis points, half away from zero) |
| Quantities | `qty.ToMilli`, `qty.Amount` (decimal quantities as thousandths) |
| Errors | `apperr.Invalidf(field, msg)` 422, `&apperr.Conflict{}` 409, `apperr.ErrNotFound` 404; `apperr.Reply(c, status, v, err)` |
| Paging | `business.Paging(c)` |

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
   * The ID is lower-case letters and digits. A few IDs are reserved because the core uses them as path segments: `core`, `modules`, `members`, `stores`, `plan`, `public`, `platform`.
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
