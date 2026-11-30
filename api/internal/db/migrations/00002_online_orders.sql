-- +goose Up
-- Online ordering channels (Swiggy, Zomato, ...) reached through a provider such as UrbanPiper.
-- Item reference IDs sent to providers are our product UUIDs, so incoming order lines map back without a lookup table.

-- One provider connection per store.
CREATE TABLE channel_connections (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id            uuid NOT NULL,
    business_id         uuid NOT NULL,
    provider            text NOT NULL CHECK (provider IN ('urbanpiper', 'sandbox')),
    platforms           text[] NOT NULL DEFAULT '{}',          -- e.g. {swiggy,zomato}
    location_ref        text NOT NULL DEFAULT '',              -- the store's ID at the provider
    credentials         bytea,                                 -- AES-GCM sealed JSON (internal/channels/secret.go)
    webhook_token_hash  bytea NOT NULL,                        -- sha256 of the token in the webhook URL
    enabled             boolean NOT NULL DEFAULT true,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, provider),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE
);

-- Which products a store sells online, and whether they can be ordered right now.
CREATE TABLE channel_items (
    store_id     uuid NOT NULL,
    product_id   uuid NOT NULL,
    business_id  uuid NOT NULL,
    listed       boolean NOT NULL DEFAULT false,   -- on the online menu
    available    boolean NOT NULL DEFAULT true,    -- manual "sold out" switch
    sync_stock   boolean NOT NULL DEFAULT true,    -- also mark sold out when store stock is 0 or less
    updated_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (store_id, product_id),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (product_id, business_id) REFERENCES products (id, business_id) ON DELETE CASCADE
);

-- The in-stock state last sent to each connection, so only changes are sent.
CREATE TABLE channel_item_state (
    connection_id  uuid NOT NULL REFERENCES channel_connections (id) ON DELETE CASCADE,
    product_id     uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
    in_stock       boolean NOT NULL,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (connection_id, product_id)
);

-- Calls to providers, retried with backoff by channels.Worker.
CREATE TABLE channel_jobs (
    id             bigserial PRIMARY KEY,
    connection_id  uuid NOT NULL REFERENCES channel_connections (id) ON DELETE CASCADE,
    kind           text NOT NULL CHECK (kind IN ('menu', 'stock', 'store_status', 'order_status')),
    payload        jsonb NOT NULL DEFAULT '{}',
    attempts       integer NOT NULL DEFAULT 0,
    run_after      timestamptz NOT NULL DEFAULT now(),
    last_error     text NOT NULL DEFAULT '',
    done_at        timestamptz,
    failed         boolean NOT NULL DEFAULT false,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX channel_jobs_pending_idx ON channel_jobs (run_after) WHERE done_at IS NULL AND NOT failed;
CREATE INDEX channel_jobs_connection_idx ON channel_jobs (connection_id, created_at DESC);
-- A menu push sends the whole menu, so one pending push per connection is enough (Zomato hides the restaurant
-- from search briefly on every menu update).
CREATE UNIQUE INDEX channel_jobs_one_menu_key ON channel_jobs (connection_id) WHERE kind = 'menu' AND done_at IS NULL AND NOT failed;

CREATE TABLE online_orders (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    connection_id      uuid NOT NULL REFERENCES channel_connections (id) ON DELETE CASCADE,
    store_id           uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    platform           text NOT NULL,                      -- swiggy, zomato, ...
    external_id        text NOT NULL,                      -- the provider's order ID (status updates use it)
    platform_order_id  text NOT NULL DEFAULT '',           -- the platform's own ID, shown to staff and riders
    status             text NOT NULL CHECK (status IN ('placed', 'accepted', 'ready', 'dispatched', 'completed', 'cancelled')),
    customer_name      text NOT NULL DEFAULT '',
    customer_phone     text NOT NULL DEFAULT '',
    customer_address   text NOT NULL DEFAULT '',
    instructions       text NOT NULL DEFAULT '',
    payment_method     text NOT NULL DEFAULT '',
    subtotal           bigint NOT NULL DEFAULT 0,
    discount           bigint NOT NULL DEFAULT 0,
    tax                bigint NOT NULL DEFAULT 0,
    charges            bigint NOT NULL DEFAULT 0,
    total              bigint NOT NULL DEFAULT 0,
    rider_status       text NOT NULL DEFAULT '',
    rider_name         text NOT NULL DEFAULT '',
    rider_phone        text NOT NULL DEFAULT '',
    cancel_reason      text NOT NULL DEFAULT '',
    accepted_by        uuid REFERENCES users (id),
    stock_deducted     boolean NOT NULL DEFAULT false,
    placed_at          timestamptz NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    payload            jsonb NOT NULL DEFAULT '{}',        -- what the provider sent, for support
    UNIQUE (connection_id, external_id)
);
CREATE INDEX online_orders_store_idx ON online_orders (store_id, created_at DESC);
CREATE INDEX online_orders_open_idx ON online_orders (store_id) WHERE status IN ('placed', 'accepted', 'ready');

CREATE TABLE online_order_lines (
    order_id          uuid NOT NULL REFERENCES online_orders (id) ON DELETE CASCADE,
    position          integer NOT NULL,
    product_id        uuid REFERENCES products (id) ON DELETE SET NULL,   -- null: not one of our products
    external_item_id  text NOT NULL DEFAULT '',
    name              text NOT NULL,
    quantity_milli    bigint NOT NULL CHECK (quantity_milli > 0),
    unit_price        bigint NOT NULL,
    total             bigint NOT NULL,
    note              text NOT NULL DEFAULT '',                          -- add-ons and options
    PRIMARY KEY (order_id, position)
);

ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_reason_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_reason_check
    CHECK (reason IN ('sale', 'refund', 'receive', 'count', 'damage', 'return', 'correction', 'online_order'));
ALTER TABLE stock_movements ADD COLUMN online_order_id uuid REFERENCES online_orders (id) ON DELETE SET NULL;

-- +goose Down
DELETE FROM stock_movements WHERE reason = 'online_order';
ALTER TABLE stock_movements DROP COLUMN online_order_id;
ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_reason_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_reason_check
    CHECK (reason IN ('sale', 'refund', 'receive', 'count', 'damage', 'return', 'correction'));
DROP TABLE online_order_lines, online_orders, channel_jobs, channel_item_state, channel_items, channel_connections;
