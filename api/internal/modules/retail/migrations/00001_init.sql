-- +goose Up
-- Retail module (supermarkets, groceries, shops). Quantities are bigint thousandths ("milli", 1.250 kg = 1250).

-- Per-store receipt numbering.
CREATE TABLE retail_store_counters (
    store_id      uuid PRIMARY KEY REFERENCES stores (id) ON DELETE CASCADE,
    next_sale_no  bigint NOT NULL DEFAULT 1
);

-- Catalog ----------------------------------------------------------------------------------------

CREATE TABLE retail_categories (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id)
);
CREATE UNIQUE INDEX retail_categories_name_key ON retail_categories (business_id, lower(name));

CREATE TABLE retail_products (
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
    archived      boolean NOT NULL DEFAULT false,   -- "deleted": kept for old retail_sales, never active
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id),
    FOREIGN KEY (category_id, business_id) REFERENCES retail_categories (id, business_id) ON DELETE SET NULL (category_id),
    CHECK (NOT (archived AND active))
);
CREATE UNIQUE INDEX retail_products_barcode_key ON retail_products (business_id, barcode) WHERE barcode <> '' AND NOT archived;
CREATE UNIQUE INDEX retail_products_sku_key ON retail_products (business_id, lower(sku)) WHERE sku <> '' AND NOT archived;
CREATE INDEX retail_products_active_idx ON retail_products (business_id) WHERE active;
CREATE INDEX retail_products_updated_idx ON retail_products (business_id, updated_at);
CREATE INDEX retail_products_name_idx ON retail_products (business_id, lower(name));

-- Stock per store (and an optional store price).
CREATE TABLE retail_inventory (
    store_id        uuid NOT NULL,
    product_id      uuid NOT NULL,
    business_id     uuid NOT NULL,
    quantity_milli  bigint NOT NULL DEFAULT 0,       -- may go negative: the till never blocks a sale
    reorder_milli   bigint NOT NULL DEFAULT 0 CHECK (reorder_milli >= 0),
    price_override  bigint CHECK (price_override >= 0),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (store_id, product_id),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (product_id, business_id) REFERENCES retail_products (id, business_id) ON DELETE CASCADE
);
CREATE INDEX retail_inventory_updated_idx ON retail_inventory (store_id, updated_at);

-- Sales -------------------------------------------------------------------------------------------

-- id comes from the till (client UUID): sending the same sale twice is a no-op.
CREATE TABLE retail_sales (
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
CREATE INDEX retail_sales_store_time_idx ON retail_sales (store_id, occurred_at DESC);

CREATE TABLE retail_sale_lines (
    id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sale_id                  uuid NOT NULL REFERENCES retail_sales (id) ON DELETE CASCADE,
    position                 integer NOT NULL,
    product_id               uuid NOT NULL REFERENCES retail_products (id),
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
CREATE INDEX retail_sale_lines_product_idx ON retail_sale_lines (product_id);

CREATE TABLE retail_sale_payments (
    sale_id    uuid NOT NULL REFERENCES retail_sales (id) ON DELETE CASCADE,
    position   integer NOT NULL,
    method     text NOT NULL CHECK (method IN ('cash', 'card', 'upi', 'other')),
    amount     bigint NOT NULL CHECK (amount > 0),
    reference  text NOT NULL DEFAULT '',
    PRIMARY KEY (sale_id, position)
);

-- id from the client, like retail_sales.
CREATE TABLE retail_refunds (
    id          uuid PRIMARY KEY,
    sale_id     uuid NOT NULL REFERENCES retail_sales (id) ON DELETE CASCADE,
    amount      bigint NOT NULL CHECK (amount >= 0),
    tax         bigint NOT NULL,
    method      text NOT NULL CHECK (method IN ('cash', 'card', 'upi', 'other')),
    reason      text NOT NULL DEFAULT '',
    restock     boolean NOT NULL,
    user_id     uuid NOT NULL REFERENCES users (id),
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX retail_refunds_sale_idx ON retail_refunds (sale_id);
CREATE INDEX retail_refunds_time_idx ON retail_refunds (created_at);

CREATE TABLE retail_refund_lines (
    refund_id       uuid NOT NULL REFERENCES retail_refunds (id) ON DELETE CASCADE,
    line_id         uuid NOT NULL REFERENCES retail_sale_lines (id) ON DELETE CASCADE,
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    amount          bigint NOT NULL,
    tax             bigint NOT NULL,
    PRIMARY KEY (refund_id, line_id)
);

-- Every stock change, for the audit trail.
CREATE TABLE retail_stock_movements (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id      uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    product_id    uuid NOT NULL REFERENCES retail_products (id) ON DELETE CASCADE,
    change_milli  bigint NOT NULL,
    reason        text NOT NULL CHECK (reason IN ('sale', 'refund', 'receive', 'count', 'damage', 'return', 'correction')),
    note          text NOT NULL DEFAULT '',
    sale_id       uuid REFERENCES retail_sales (id) ON DELETE SET NULL,
    user_id       uuid NOT NULL REFERENCES users (id),
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX retail_stock_movements_product_idx ON retail_stock_movements (store_id, product_id, created_at DESC);

-- +goose Down
DROP TABLE retail_stock_movements, retail_refund_lines, retail_refunds, retail_sale_payments, retail_sale_lines,
    retail_sales, retail_inventory, retail_products, retail_categories, retail_store_counters;
