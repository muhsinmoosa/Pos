-- +goose Up
-- Restaurant module ("hotel" in South Asian usage): menu, recipes (bill of materials), ingredient stock per outlet,
-- tables, orders from every channel (dine-in, takeaway, delivery, Swiggy/Zomato), kitchen order tickets (KOT),
-- bills and payments. Quantities are bigint thousandths ("milli": 0.250 kg = 250); money is bigint minor units.

-- Per-outlet numbering (locked while numbering, so numbers never repeat).
CREATE TABLE restaurant_settings (
    store_id       uuid PRIMARY KEY REFERENCES stores (id) ON DELETE CASCADE,
    next_order_no  bigint NOT NULL DEFAULT 1,
    next_kot_no    bigint NOT NULL DEFAULT 1
);

-- Menu (business-wide) ----------------------------------------------------------------------------------------------

CREATE TABLE restaurant_categories (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    position     integer NOT NULL DEFAULT 0,
    UNIQUE (id, business_id)
);
CREATE UNIQUE INDEX restaurant_categories_name_key ON restaurant_categories (business_id, lower(name));

CREATE TABLE restaurant_items (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    category_id   uuid,
    name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    short_code    text NOT NULL DEFAULT '',                 -- quick entry code, e.g. "CB" for chicken biryani
    description   text NOT NULL DEFAULT '',
    price         bigint NOT NULL CHECK (price >= 0),
    tax_rate_bps  integer NOT NULL DEFAULT 500 CHECK (tax_rate_bps BETWEEN 0 AND 10000),  -- GST on restaurant food: 5%
    food_type     text NOT NULL DEFAULT 'veg' CHECK (food_type IN ('veg', 'non_veg', 'egg')),
    station       text NOT NULL DEFAULT 'kitchen' CHECK (station ~ '^[a-z_]{2,20}$'),    -- KOTs are split by station: kitchen, bar…
    active        boolean NOT NULL DEFAULT true,
    archived      boolean NOT NULL DEFAULT false,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id),
    FOREIGN KEY (category_id, business_id) REFERENCES restaurant_categories (id, business_id) ON DELETE SET NULL (category_id),
    CHECK (NOT (archived AND active))
);
CREATE UNIQUE INDEX restaurant_items_code_key ON restaurant_items (business_id, lower(short_code)) WHERE short_code <> '' AND NOT archived;
CREATE INDEX restaurant_items_active_idx ON restaurant_items (business_id) WHERE active;

-- Ingredients (raw materials) and recipes --------------------------------------------------------------------------

CREATE TABLE restaurant_ingredients (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    unit         text NOT NULL CHECK (unit IN ('g', 'kg', 'ml', 'l', 'each')),
    cost         bigint NOT NULL DEFAULT 0 CHECK (cost >= 0),           -- per unit
    archived     boolean NOT NULL DEFAULT false,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id)
);
CREATE UNIQUE INDEX restaurant_ingredients_name_key ON restaurant_ingredients (business_id, lower(name)) WHERE NOT archived;

-- What one portion of a menu item uses. Items without a recipe don't track stock.
CREATE TABLE restaurant_recipe_lines (
    item_id         uuid NOT NULL,
    ingredient_id   uuid NOT NULL,
    business_id     uuid NOT NULL,
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    PRIMARY KEY (item_id, ingredient_id),
    FOREIGN KEY (item_id, business_id) REFERENCES restaurant_items (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (ingredient_id, business_id) REFERENCES restaurant_ingredients (id, business_id)
);
CREATE INDEX restaurant_recipe_lines_ingredient_idx ON restaurant_recipe_lines (ingredient_id);

-- Per outlet --------------------------------------------------------------------------------------------------------

CREATE TABLE restaurant_ingredient_stock (
    store_id        uuid NOT NULL,
    ingredient_id   uuid NOT NULL,
    business_id     uuid NOT NULL,
    quantity_milli  bigint NOT NULL DEFAULT 0,              -- may go negative: the kitchen never stops for stock
    reorder_milli   bigint NOT NULL DEFAULT 0 CHECK (reorder_milli >= 0),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (store_id, ingredient_id),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (ingredient_id, business_id) REFERENCES restaurant_ingredients (id, business_id) ON DELETE CASCADE
);

-- Staff switch a dish off at one outlet ("86"), or change its price there.
CREATE TABLE restaurant_item_outlet (
    store_id        uuid NOT NULL,
    item_id         uuid NOT NULL,
    business_id     uuid NOT NULL,
    available       boolean NOT NULL DEFAULT true,
    price_override  bigint CHECK (price_override >= 0),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (store_id, item_id),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (item_id, business_id) REFERENCES restaurant_items (id, business_id) ON DELETE CASCADE
);

CREATE TABLE restaurant_tables (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id    uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 20),   -- T1, Garden 4…
    area        text NOT NULL DEFAULT '',                              -- AC hall, terrace…
    seats       integer NOT NULL DEFAULT 4 CHECK (seats BETWEEN 1 AND 50),
    active      boolean NOT NULL DEFAULT true,
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, store_id)
);
CREATE UNIQUE INDEX restaurant_tables_name_key ON restaurant_tables (store_id, lower(name)) WHERE active;

-- Orders: every channel lands here --------------------------------------------------------------------------------

-- Online channels (Swiggy, Zomato…) are reached through a provider (UrbanPiper, sandbox). See ../online.
CREATE TABLE restaurant_channel_connections (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id            uuid NOT NULL,
    business_id         uuid NOT NULL,
    provider            text NOT NULL CHECK (provider IN ('urbanpiper', 'sandbox')),
    platforms           text[] NOT NULL DEFAULT '{}',          -- e.g. {swiggy,zomato}
    location_ref        text NOT NULL DEFAULT '',              -- the outlet's ID at the provider
    credentials         bytea,                                 -- AES-GCM sealed JSON (online/secret.go)
    webhook_token_hash  bytea NOT NULL,                        -- sha256 of the token in the webhook URL
    enabled             boolean NOT NULL DEFAULT true,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, provider),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE
);

-- id may come from the client (offline-safe, idempotent) or the server.
CREATE TABLE restaurant_orders (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id         uuid NOT NULL,
    business_id      uuid NOT NULL,
    number           bigint NOT NULL,
    type             text NOT NULL CHECK (type IN ('dine_in', 'takeaway', 'delivery', 'online')),
    channel          text NOT NULL DEFAULT 'pos',               -- pos, swiggy, zomato…
    table_id         uuid,
    covers           integer NOT NULL DEFAULT 0 CHECK (covers BETWEEN 0 AND 200),
    status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'billed', 'paid', 'cancelled')),
    customer_name    text NOT NULL DEFAULT '',
    customer_phone   text NOT NULL DEFAULT '',
    customer_address text NOT NULL DEFAULT '',
    note             text NOT NULL DEFAULT '',
    discount_bps     integer NOT NULL DEFAULT 0 CHECK (discount_bps BETWEEN 0 AND 10000),
    subtotal         bigint NOT NULL DEFAULT 0,               -- line amounts before discount
    discount         bigint NOT NULL DEFAULT 0,
    tax              bigint NOT NULL DEFAULT 0,
    total            bigint NOT NULL DEFAULT 0,
    paid             bigint NOT NULL DEFAULT 0,
    change           bigint NOT NULL DEFAULT 0,
    cancel_reason    text NOT NULL DEFAULT '',
    created_by       uuid REFERENCES users (id),               -- null for orders from online channels
    billed_at        timestamptz,
    closed_at        timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    -- Online orders (type = 'online')
    connection_id     uuid REFERENCES restaurant_channel_connections (id) ON DELETE SET NULL,
    external_id       text,                                      -- the provider's order ID
    platform_order_id text NOT NULL DEFAULT '',
    online_status     text CHECK (online_status IN ('placed', 'accepted', 'ready', 'dispatched', 'completed', 'cancelled')),
    payment_method    text NOT NULL DEFAULT '',                  -- as the platform says (prepaid, cod…)
    rider_status      text NOT NULL DEFAULT '',
    rider_name        text NOT NULL DEFAULT '',
    rider_phone       text NOT NULL DEFAULT '',
    platform_total    bigint,                                    -- what the platform charged, for reconciling
    payload           jsonb,                                     -- what the provider sent, for support
    UNIQUE (store_id, number),
    UNIQUE (connection_id, external_id),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (table_id, store_id) REFERENCES restaurant_tables (id, store_id),
    CHECK ((type = 'online') = (online_status IS NOT NULL)),
    CHECK (type = 'dine_in' OR table_id IS NULL)
);
-- One running order per table.
CREATE UNIQUE INDEX restaurant_orders_table_open_key ON restaurant_orders (table_id) WHERE status IN ('open', 'billed');
CREATE INDEX restaurant_orders_store_idx ON restaurant_orders (store_id, created_at DESC);
CREATE INDEX restaurant_orders_open_idx ON restaurant_orders (store_id) WHERE status IN ('open', 'billed');

-- Kitchen order tickets: lines sent to a station together.
CREATE TABLE restaurant_kots (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id    uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    order_id    uuid NOT NULL REFERENCES restaurant_orders (id) ON DELETE CASCADE,
    number      bigint NOT NULL,
    station     text NOT NULL,
    status      text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'preparing', 'ready', 'served', 'cancelled')),
    created_by  uuid REFERENCES users (id),
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, number)
);
CREATE INDEX restaurant_kots_active_idx ON restaurant_kots (store_id, station, created_at) WHERE status IN ('new', 'preparing', 'ready');

CREATE TABLE restaurant_order_lines (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id        uuid NOT NULL REFERENCES restaurant_orders (id) ON DELETE CASCADE,
    position        integer NOT NULL,
    item_id         uuid REFERENCES restaurant_items (id),       -- null: an online item we couldn't map
    external_item_id text NOT NULL DEFAULT '',
    name            text NOT NULL,
    station         text NOT NULL DEFAULT 'kitchen',
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    unit_price      bigint NOT NULL,
    tax_rate_bps    integer NOT NULL,
    note            text NOT NULL DEFAULT '',                     -- "less spicy", add-ons
    kot_id          uuid REFERENCES restaurant_kots (id),         -- null until sent to the kitchen
    voided          boolean NOT NULL DEFAULT false,
    void_reason     text NOT NULL DEFAULT '',
    created_by      uuid REFERENCES users (id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (order_id, position)
);
CREATE INDEX restaurant_order_lines_kot_idx ON restaurant_order_lines (kot_id);
CREATE INDEX restaurant_order_lines_item_idx ON restaurant_order_lines (item_id);

CREATE TABLE restaurant_payments (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id    uuid NOT NULL REFERENCES restaurant_orders (id) ON DELETE CASCADE,
    method      text NOT NULL CHECK (method IN ('cash', 'card', 'upi', 'online', 'other')),
    amount      bigint NOT NULL CHECK (amount > 0),
    reference   text NOT NULL DEFAULT '',
    created_by  uuid REFERENCES users (id),
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX restaurant_payments_order_idx ON restaurant_payments (order_id);

-- Every ingredient stock change.
CREATE TABLE restaurant_stock_movements (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id       uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    ingredient_id  uuid NOT NULL REFERENCES restaurant_ingredients (id) ON DELETE CASCADE,
    change_milli   bigint NOT NULL,
    reason         text NOT NULL CHECK (reason IN ('kot', 'kot_cancelled', 'purchase', 'count', 'waste', 'correction')),
    note           text NOT NULL DEFAULT '',
    kot_id         uuid REFERENCES restaurant_kots (id) ON DELETE SET NULL,
    user_id        uuid REFERENCES users (id),
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX restaurant_stock_movements_idx ON restaurant_stock_movements (store_id, ingredient_id, created_at DESC);

-- Online channels -------------------------------------------------------------------------------------------------

-- Which menu items an outlet lists online (availability itself = staff switch + ingredients on hand).
CREATE TABLE restaurant_online_items (
    store_id     uuid NOT NULL,
    item_id      uuid NOT NULL,
    business_id  uuid NOT NULL,
    listed       boolean NOT NULL DEFAULT false,
    updated_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (store_id, item_id),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (item_id, business_id) REFERENCES restaurant_items (id, business_id) ON DELETE CASCADE
);

-- The in-stock state last sent to each connection, so only changes are sent.
CREATE TABLE restaurant_channel_item_state (
    connection_id  uuid NOT NULL REFERENCES restaurant_channel_connections (id) ON DELETE CASCADE,
    item_id        uuid NOT NULL REFERENCES restaurant_items (id) ON DELETE CASCADE,
    in_stock       boolean NOT NULL,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (connection_id, item_id)
);

-- Calls to providers, retried with backoff by online.Worker.
CREATE TABLE restaurant_channel_jobs (
    id             bigserial PRIMARY KEY,
    connection_id  uuid NOT NULL REFERENCES restaurant_channel_connections (id) ON DELETE CASCADE,
    kind           text NOT NULL CHECK (kind IN ('menu', 'stock', 'store_status', 'order_status')),
    payload        jsonb NOT NULL DEFAULT '{}',
    attempts       integer NOT NULL DEFAULT 0,
    run_after      timestamptz NOT NULL DEFAULT now(),
    last_error     text NOT NULL DEFAULT '',
    done_at        timestamptz,
    failed         boolean NOT NULL DEFAULT false,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX restaurant_channel_jobs_pending_idx ON restaurant_channel_jobs (run_after) WHERE done_at IS NULL AND NOT failed;
CREATE INDEX restaurant_channel_jobs_connection_idx ON restaurant_channel_jobs (connection_id, created_at DESC);
-- A menu push sends the whole menu, so one pending push per connection is enough (Zomato hides the restaurant
-- from search briefly on every menu update).
CREATE UNIQUE INDEX restaurant_channel_jobs_one_menu_key ON restaurant_channel_jobs (connection_id)
    WHERE kind = 'menu' AND done_at IS NULL AND NOT failed;

-- +goose Down
DROP TABLE restaurant_channel_jobs, restaurant_channel_item_state, restaurant_online_items, restaurant_stock_movements,
    restaurant_payments, restaurant_order_lines, restaurant_kots, restaurant_orders, restaurant_channel_connections,
    restaurant_tables, restaurant_item_outlet, restaurant_ingredient_stock, restaurant_recipe_lines,
    restaurant_ingredients, restaurant_items, restaurant_categories, restaurant_settings;
