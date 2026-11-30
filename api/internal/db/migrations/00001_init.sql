-- +goose Up
-- Conventions: money = bigint minor units of the business currency; quantities = bigint thousandths
-- ("milli", 1.250 kg = 1250); tax rates = basis points. users.id = Kratos identity ID = OAuth subject.

CREATE TABLE users (
    id          uuid PRIMARY KEY,
    email       text NOT NULL DEFAULT '',
    name        text NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_email_idx ON users (lower(email));

-- A business (tenant) owns the catalog and one or more stores. The plan sets the limits.
CREATE TABLE businesses (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    currency            text NOT NULL DEFAULT 'INR' CHECK (currency ~ '^[A-Z]{3}$'),
    plan                text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro')),
    prices_include_tax  boolean NOT NULL DEFAULT true,
    receipt_footer      text NOT NULL DEFAULT '',
    created_by          uuid NOT NULL REFERENCES users (id),
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Mirrors OpenFGA tuples for listing (OpenFGA is the authority for checks). Written in the same
-- transaction as the fga_outbox rows.
CREATE TABLE business_members (
    business_id uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role        text NOT NULL CHECK (role IN ('owner', 'admin')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, user_id)
);
CREATE INDEX business_members_user_idx ON business_members (user_id);

CREATE TABLE stores (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    code         text NOT NULL CHECK (code ~ '^[A-Z0-9]{1,8}$'),
    address      text NOT NULL DEFAULT '',
    phone        text NOT NULL DEFAULT '',
    timezone     text NOT NULL DEFAULT 'UTC',
    next_sale_no bigint NOT NULL DEFAULT 1,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, code),
    UNIQUE (id, business_id)
);

CREATE TABLE store_members (
    store_id    uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role        text NOT NULL CHECK (role IN ('manager', 'cashier')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (store_id, user_id)
);
CREATE INDEX store_members_user_idx ON store_members (user_id);

-- Catalog ----------------------------------------------------------------------------------------

CREATE TABLE categories (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id)
);
CREATE UNIQUE INDEX categories_name_key ON categories (business_id, lower(name));

CREATE TABLE products (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    category_id   uuid,
    name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    sku           text NOT NULL DEFAULT '',
    barcode       text NOT NULL DEFAULT '',
    unit          text NOT NULL DEFAULT 'each' CHECK (unit IN ('each', 'kg', 'g', 'l', 'ml')),
    price         bigint NOT NULL CHECK (price >= 0),
    cost          bigint NOT NULL DEFAULT 0 CHECK (cost >= 0),
    tax_rate_bps  integer NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
    active        boolean NOT NULL DEFAULT true,
    archived      boolean NOT NULL DEFAULT false,   -- "deleted": kept for old sales, never active
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id),
    FOREIGN KEY (category_id, business_id) REFERENCES categories (id, business_id) ON DELETE SET NULL (category_id),
    CHECK (NOT (archived AND active))
);
CREATE UNIQUE INDEX products_barcode_key ON products (business_id, barcode) WHERE barcode <> '' AND NOT archived;
CREATE UNIQUE INDEX products_sku_key ON products (business_id, lower(sku)) WHERE sku <> '' AND NOT archived;
CREATE INDEX products_active_idx ON products (business_id) WHERE active;
CREATE INDEX products_updated_idx ON products (business_id, updated_at);
CREATE INDEX products_name_idx ON products (business_id, lower(name));

-- Stock per store (and an optional store price).
CREATE TABLE inventory (
    store_id        uuid NOT NULL,
    product_id      uuid NOT NULL,
    business_id     uuid NOT NULL,
    quantity_milli  bigint NOT NULL DEFAULT 0,       -- may go negative: the till never blocks a sale
    reorder_milli   bigint NOT NULL DEFAULT 0 CHECK (reorder_milli >= 0),
    price_override  bigint CHECK (price_override >= 0),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (store_id, product_id),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (product_id, business_id) REFERENCES products (id, business_id) ON DELETE CASCADE
);
CREATE INDEX inventory_updated_idx ON inventory (store_id, updated_at);

-- Sales -------------------------------------------------------------------------------------------

-- id comes from the till (client UUID): sending the same sale twice is a no-op.
CREATE TABLE sales (
    id              uuid PRIMARY KEY,
    store_id        uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    number          bigint NOT NULL,
    cashier_id      uuid NOT NULL REFERENCES users (id),
    customer_name   text NOT NULL DEFAULT '',
    customer_phone  text NOT NULL DEFAULT '',
    note            text NOT NULL DEFAULT '',
    subtotal        bigint NOT NULL,
    discount        bigint NOT NULL,
    tax             bigint NOT NULL,
    total           bigint NOT NULL,
    paid            bigint NOT NULL,
    change          bigint NOT NULL,
    refunded        bigint NOT NULL DEFAULT 0,
    occurred_at     timestamptz NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, number)
);
CREATE INDEX sales_store_time_idx ON sales (store_id, occurred_at DESC);

CREATE TABLE sale_lines (
    id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sale_id                  uuid NOT NULL REFERENCES sales (id) ON DELETE CASCADE,
    position                 integer NOT NULL,
    product_id               uuid NOT NULL REFERENCES products (id),
    name                     text NOT NULL,
    sku                      text NOT NULL,
    barcode                  text NOT NULL,
    unit                     text NOT NULL,
    quantity_milli           bigint NOT NULL CHECK (quantity_milli > 0),
    unit_price               bigint NOT NULL,
    discount                 bigint NOT NULL,
    tax_rate_bps             integer NOT NULL,
    tax                      bigint NOT NULL,
    total                    bigint NOT NULL,
    refunded_quantity_milli  bigint NOT NULL DEFAULT 0 CHECK (refunded_quantity_milli BETWEEN 0 AND quantity_milli),
    UNIQUE (sale_id, position)
);
CREATE INDEX sale_lines_product_idx ON sale_lines (product_id);

CREATE TABLE sale_payments (
    sale_id    uuid NOT NULL REFERENCES sales (id) ON DELETE CASCADE,
    position   integer NOT NULL,
    method     text NOT NULL CHECK (method IN ('cash', 'card', 'upi', 'other')),
    amount     bigint NOT NULL CHECK (amount > 0),
    reference  text NOT NULL DEFAULT '',
    PRIMARY KEY (sale_id, position)
);

-- id from the client, like sales.
CREATE TABLE refunds (
    id          uuid PRIMARY KEY,
    sale_id     uuid NOT NULL REFERENCES sales (id) ON DELETE CASCADE,
    amount      bigint NOT NULL CHECK (amount >= 0),
    tax         bigint NOT NULL,
    method      text NOT NULL CHECK (method IN ('cash', 'card', 'upi', 'other')),
    reason      text NOT NULL DEFAULT '',
    restock     boolean NOT NULL,
    user_id     uuid NOT NULL REFERENCES users (id),
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refunds_sale_idx ON refunds (sale_id);
CREATE INDEX refunds_time_idx ON refunds (created_at);

CREATE TABLE refund_lines (
    refund_id       uuid NOT NULL REFERENCES refunds (id) ON DELETE CASCADE,
    line_id         uuid NOT NULL REFERENCES sale_lines (id) ON DELETE CASCADE,
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    amount          bigint NOT NULL,
    tax             bigint NOT NULL,
    PRIMARY KEY (refund_id, line_id)
);

-- Every stock change, for the audit trail.
CREATE TABLE stock_movements (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id      uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    product_id    uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
    change_milli  bigint NOT NULL,
    reason        text NOT NULL CHECK (reason IN ('sale', 'refund', 'receive', 'count', 'damage', 'return', 'correction')),
    note          text NOT NULL DEFAULT '',
    sale_id       uuid REFERENCES sales (id) ON DELETE SET NULL,
    user_id       uuid NOT NULL REFERENCES users (id),
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_movements_product_idx ON stock_movements (store_id, product_id, created_at DESC);

-- OpenFGA tuple changes, written in the business transaction and applied by authz.Outbox.
CREATE TABLE fga_outbox (
    id          bigserial PRIMARY KEY,
    op          text NOT NULL CHECK (op IN ('write', 'delete')),
    fga_user    text NOT NULL,
    relation    text NOT NULL,
    object      text NOT NULL,
    attempts    integer NOT NULL DEFAULT 0,
    last_error  text NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE fga_outbox, stock_movements, refund_lines, refunds, sale_payments, sale_lines, sales, inventory,
    products, categories, store_members, stores, business_members, businesses, users;
