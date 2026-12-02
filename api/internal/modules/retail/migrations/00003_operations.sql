-- +goose Up
-- Phase 2 in retail: held bills, exchanges, several barcodes and pack sizes, MRP, weighing-scale labels, variants,
-- batches with expiry, purchasing (orders, goods received, returns), stock counts, transfers, promotions, price lists.

-- Settings: weighing-scale EAN-13 labels ("2P IIIII VVVVV C": prefix, item code, weight or price, check digit),
-- expiry handling.
ALTER TABLE retail_settings
    ADD COLUMN scale_prefixes     text[] NOT NULL DEFAULT '{}',          -- e.g. {21,22}; empty = labels off
    ADD COLUMN scale_item_digits  integer NOT NULL DEFAULT 5 CHECK (scale_item_digits BETWEEN 4 AND 6),
    ADD COLUMN scale_embeds       text NOT NULL DEFAULT 'weight' CHECK (scale_embeds IN ('weight', 'price')),
    ADD COLUMN scale_decimals     integer NOT NULL DEFAULT 3 CHECK (scale_decimals BETWEEN 0 AND 3),
    ADD COLUMN near_expiry_days   integer NOT NULL DEFAULT 30 CHECK (near_expiry_days BETWEEN 0 AND 365),
    ADD COLUMN expired_policy     text NOT NULL DEFAULT 'block' CHECK (expired_policy IN ('block', 'warn'));

ALTER TABLE retail_store_counters
    ADD COLUMN next_po_no        bigint NOT NULL DEFAULT 1,
    ADD COLUMN next_grn_no       bigint NOT NULL DEFAULT 1,
    ADD COLUMN next_return_no    bigint NOT NULL DEFAULT 1,
    ADD COLUMN next_count_no     bigint NOT NULL DEFAULT 1,
    ADD COLUMN next_transfer_no  bigint NOT NULL DEFAULT 1;

-- Products: MRP (printed maximum price; selling above it is warned about), PLU for scale labels, batches, variants.
-- A product with variant_options (["Size","Colour"]) is a parent: it is not sold itself; its variants point at it
-- with parent_id and carry attributes ({"Size":"M","Colour":"Red"}).
ALTER TABLE retail_products
    ADD COLUMN mrp              bigint CHECK (mrp >= 0),
    ADD COLUMN plu              text NOT NULL DEFAULT '',
    ADD COLUMN track_batches    boolean NOT NULL DEFAULT false,
    ADD COLUMN parent_id        uuid,
    ADD COLUMN variant_options  jsonb NOT NULL DEFAULT '[]',
    ADD COLUMN attributes       jsonb NOT NULL DEFAULT '{}',
    ADD FOREIGN KEY (parent_id, business_id) REFERENCES retail_products (id, business_id) ON DELETE SET NULL (parent_id);
CREATE UNIQUE INDEX retail_products_plu_key ON retail_products (business_id, plu) WHERE plu <> '' AND NOT archived;
CREATE INDEX retail_products_parent_idx ON retail_products (parent_id) WHERE parent_id IS NOT NULL;

-- More barcodes for a product. pack_milli is how many base units one scan is (a case of 12 = 12000); price is the
-- pack's own price (NULL = pack_milli × the unit price).
CREATE TABLE retail_product_barcodes (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL,
    product_id   uuid NOT NULL,
    barcode      text NOT NULL,
    label        text NOT NULL DEFAULT '',
    pack_milli   bigint NOT NULL DEFAULT 1000 CHECK (pack_milli > 0),
    price        bigint CHECK (price >= 0),
    FOREIGN KEY (product_id, business_id) REFERENCES retail_products (id, business_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX retail_product_barcodes_key ON retail_product_barcodes (business_id, barcode);
CREATE INDEX retail_product_barcodes_product_idx ON retail_product_barcodes (product_id);

-- Batches: stock of a batch-tracked product per store and batch. The batches add up to retail_inventory (except
-- stock sold beyond what the batches held, which stays unbatched).
CREATE TABLE retail_batches (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id     uuid NOT NULL,
    store_id        uuid NOT NULL,
    product_id      uuid NOT NULL,
    batch_no        text NOT NULL DEFAULT '',
    expires_on      date,
    quantity_milli  bigint NOT NULL DEFAULT 0 CHECK (quantity_milli >= 0),
    cost            bigint NOT NULL DEFAULT 0,
    created_at      timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (product_id, business_id) REFERENCES retail_products (id, business_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX retail_batches_key ON retail_batches (store_id, product_id, batch_no, COALESCE(expires_on, 'infinity'::date));
CREATE INDEX retail_batches_expiry_idx ON retail_batches (store_id, expires_on) WHERE quantity_milli > 0;

-- Which batches a sale line took (first expiry first out), so refunds put them back.
CREATE TABLE retail_sale_line_batches (
    line_id         uuid NOT NULL REFERENCES retail_sale_lines (id) ON DELETE CASCADE,
    batch_id        uuid NOT NULL REFERENCES retail_batches (id) ON DELETE CASCADE,
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    PRIMARY KEY (line_id, batch_id)
);

-- Sale lines: pack sold, promotions applied, batches.
ALTER TABLE retail_sale_lines
    ADD COLUMN pack_label      text NOT NULL DEFAULT '',
    ADD COLUMN pack_milli      bigint NOT NULL DEFAULT 0,      -- 0 = not a pack
    ADD COLUMN pack_count      bigint NOT NULL DEFAULT 0,      -- packs sold (thousandths)
    ADD COLUMN pack_price      bigint NOT NULL DEFAULT 0,
    ADD COLUMN mrp             bigint,
    ADD COLUMN attributes      jsonb NOT NULL DEFAULT '{}',
    ADD COLUMN promo_discount  bigint NOT NULL DEFAULT 0,
    ADD COLUMN promotions      jsonb NOT NULL DEFAULT '[]',    -- [{"id","name","amount"}]
    ADD COLUMN gross           bigint NOT NULL DEFAULT 0;      -- quantity × price, before any discount
UPDATE retail_sale_lines SET gross = round(unit_price::numeric * quantity_milli / 1000);

ALTER TABLE retail_sales
    ADD COLUMN promo_discount  bigint NOT NULL DEFAULT 0,
    ADD COLUMN coupon_codes    text[] NOT NULL DEFAULT '{}',
    ADD COLUMN exchange_of     uuid REFERENCES retail_sales (id) ON DELETE SET NULL; -- the sale whose items came back

-- Movements: more reasons, and a reference to the document behind them.
ALTER TABLE retail_stock_movements DROP CONSTRAINT retail_stock_movements_reason_check,
    ADD CONSTRAINT retail_stock_movements_reason_check CHECK (reason IN ('sale', 'refund', 'receive', 'count', 'damage',
        'return', 'correction', 'expired', 'purchase', 'purchase_return', 'transfer_out', 'transfer_in')),
    ADD COLUMN ref_type  text NOT NULL DEFAULT '',
    ADD COLUMN ref_id    uuid,
    ADD COLUMN batch_id  uuid REFERENCES retail_batches (id) ON DELETE SET NULL;

-- Held bills: a till parks a cart; any till of the store can recall it (recalling deletes it).
CREATE TABLE retail_held_bills (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id    uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    label       text NOT NULL DEFAULT '',
    cart        jsonb NOT NULL,           -- the sale input the till will send (lines, customer, discounts)
    total       bigint NOT NULL DEFAULT 0, -- the till's estimate, for the list
    held_by     uuid NOT NULL REFERENCES users (id),
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX retail_held_bills_store_idx ON retail_held_bills (store_id, created_at);

-- Promotions, applied by the server when pricing a sale. kind and params:
--   buy_x_get_y  {"buyQty":2,"getQty":1,"getPercentBps":10000}   buy 2 get 1 free (cheapest units first)
--   slab         {"slabs":[{"minQty":3,"percentBps":1000}]}       quantity slabs on the qualifying lines
--   discount     {"percentBps":500} or {"amount":1000}            per unit, off products or categories
--   bundle       {"items":[{"productId":"…","qty":1}],"price":9900}
CREATE TABLE retail_promotions (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    kind          text NOT NULL CHECK (kind IN ('buy_x_get_y', 'slab', 'discount', 'bundle')),
    params        jsonb NOT NULL DEFAULT '{}',
    product_ids   uuid[] NOT NULL DEFAULT '{}',
    category_ids  uuid[] NOT NULL DEFAULT '{}',
    starts_on     date,
    ends_on       date,
    days          integer[] NOT NULL DEFAULT '{}',   -- 0 Sunday … 6 Saturday; empty = every day
    start_time    time,
    end_time      time,
    coupon_code   text NOT NULL DEFAULT '',
    active        boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX retail_promotions_business_idx ON retail_promotions (business_id) WHERE active;

-- Price lists (wholesale…): a price per product; customers are given a list.
CREATE TABLE retail_price_lists (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id)
);
CREATE UNIQUE INDEX retail_price_lists_name_key ON retail_price_lists (business_id, lower(name));
CREATE TABLE retail_price_list_items (
    price_list_id  uuid NOT NULL REFERENCES retail_price_lists (id) ON DELETE CASCADE,
    product_id     uuid NOT NULL REFERENCES retail_products (id) ON DELETE CASCADE,
    price          bigint NOT NULL CHECK (price >= 0),
    PRIMARY KEY (price_list_id, product_id)
);
CREATE TABLE retail_customer_price_lists (
    customer_id    uuid PRIMARY KEY REFERENCES customers (id) ON DELETE CASCADE,
    business_id    uuid NOT NULL,
    price_list_id  uuid NOT NULL,
    FOREIGN KEY (price_list_id, business_id) REFERENCES retail_price_lists (id, business_id) ON DELETE CASCADE
);

-- Purchasing ------------------------------------------------------------------------------------------------

CREATE TABLE retail_purchase_orders (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL,
    store_id     uuid NOT NULL,
    supplier_id  uuid NOT NULL,
    number       bigint NOT NULL,
    status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'partly_received', 'received', 'cancelled')),
    expected_on  date,
    note         text NOT NULL DEFAULT '',
    total        bigint NOT NULL DEFAULT 0,        -- estimate at the ordered cost, before tax
    created_by   uuid NOT NULL REFERENCES users (id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, number),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (supplier_id, business_id) REFERENCES suppliers (id, business_id)
);
CREATE INDEX retail_purchase_orders_store_idx ON retail_purchase_orders (store_id, created_at DESC);

CREATE TABLE retail_purchase_order_lines (
    po_id           uuid NOT NULL REFERENCES retail_purchase_orders (id) ON DELETE CASCADE,
    position        integer NOT NULL,
    product_id      uuid NOT NULL REFERENCES retail_products (id),
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    cost            bigint NOT NULL CHECK (cost >= 0),     -- per unit, before tax
    received_milli  bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (po_id, position)
);

-- Goods received (with the supplier's bill): stock in, batches, cost update, and the bill posted to the supplier.
CREATE TABLE retail_grns (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id      uuid NOT NULL,
    store_id         uuid NOT NULL,
    supplier_id      uuid NOT NULL,
    po_id            uuid REFERENCES retail_purchase_orders (id) ON DELETE SET NULL,
    number           bigint NOT NULL,
    bill_no          text NOT NULL DEFAULT '',
    bill_date        date,
    note             text NOT NULL DEFAULT '',
    subtotal         bigint NOT NULL,   -- taxable value of the goods
    tax              bigint NOT NULL,
    charges          bigint NOT NULL DEFAULT 0,   -- freight etc., spread over the lines' landed cost
    total            bigint NOT NULL,   -- posted to the supplier
    returned         bigint NOT NULL DEFAULT 0,
    created_by       uuid NOT NULL REFERENCES users (id),
    created_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, number),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (supplier_id, business_id) REFERENCES suppliers (id, business_id)
);
CREATE INDEX retail_grns_store_idx ON retail_grns (store_id, created_at DESC);

CREATE TABLE retail_grn_lines (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    grn_id           uuid NOT NULL REFERENCES retail_grns (id) ON DELETE CASCADE,
    position         integer NOT NULL,
    product_id       uuid NOT NULL REFERENCES retail_products (id),
    quantity_milli   bigint NOT NULL CHECK (quantity_milli > 0),  -- billed
    free_milli       bigint NOT NULL DEFAULT 0 CHECK (free_milli >= 0),
    cost             bigint NOT NULL,           -- per unit billed, before tax
    taxable          bigint NOT NULL,
    tax              bigint NOT NULL,
    tax_components   jsonb NOT NULL DEFAULT '[]',
    landed_cost      bigint NOT NULL,           -- per unit received (free units and charges included)
    batch_id         uuid REFERENCES retail_batches (id) ON DELETE SET NULL,
    batch_no         text NOT NULL DEFAULT '',
    expires_on       date,
    returned_milli   bigint NOT NULL DEFAULT 0,
    UNIQUE (grn_id, position)
);

-- Purchase returns (debit notes): stock goes back to the supplier and comes off what we owe them.
CREATE TABLE retail_purchase_returns (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL,
    store_id     uuid NOT NULL,
    supplier_id  uuid NOT NULL,
    grn_id       uuid REFERENCES retail_grns (id) ON DELETE SET NULL,
    number       bigint NOT NULL,
    reason       text NOT NULL DEFAULT '',
    taxable      bigint NOT NULL,
    tax          bigint NOT NULL,
    total        bigint NOT NULL,
    created_by   uuid NOT NULL REFERENCES users (id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, number),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (supplier_id, business_id) REFERENCES suppliers (id, business_id)
);
CREATE TABLE retail_purchase_return_lines (
    return_id       uuid NOT NULL REFERENCES retail_purchase_returns (id) ON DELETE CASCADE,
    position        integer NOT NULL,
    product_id      uuid NOT NULL REFERENCES retail_products (id),
    grn_line_id     uuid REFERENCES retail_grn_lines (id) ON DELETE SET NULL,
    batch_id        uuid REFERENCES retail_batches (id) ON DELETE SET NULL,
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    cost            bigint NOT NULL,
    taxable         bigint NOT NULL,
    tax             bigint NOT NULL,
    PRIMARY KEY (return_id, position)
);

-- Stock counts and transfers ------------------------------------------------------------------------------

-- A count session: staff scan and count; expected is the stock when a product was first counted, so sales during
-- the count don't show up as variance. Applying posts counted − expected as a "count" movement.
CREATE TABLE retail_counts (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL,
    store_id     uuid NOT NULL,
    number       bigint NOT NULL,
    name         text NOT NULL DEFAULT '',
    status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'cancelled')),
    created_by   uuid NOT NULL REFERENCES users (id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    applied_by   uuid REFERENCES users (id),
    applied_at   timestamptz,
    UNIQUE (store_id, number),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE
);
CREATE TABLE retail_count_lines (
    count_id        uuid NOT NULL REFERENCES retail_counts (id) ON DELETE CASCADE,
    product_id      uuid NOT NULL REFERENCES retail_products (id) ON DELETE CASCADE,
    expected_milli  bigint NOT NULL,
    counted_milli   bigint NOT NULL DEFAULT 0 CHECK (counted_milli >= 0),
    unit_cost       bigint NOT NULL DEFAULT 0,
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (count_id, product_id)
);

-- Transfers between two stores of a business: sent (stock out, in transit), then received (stock in; what didn't
-- arrive is the discrepancy).
CREATE TABLE retail_transfers (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id    uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    from_store_id  uuid NOT NULL,
    to_store_id    uuid NOT NULL,
    number         bigint NOT NULL,
    status         text NOT NULL DEFAULT 'in_transit' CHECK (status IN ('in_transit', 'received', 'cancelled')),
    note           text NOT NULL DEFAULT '',
    sent_by        uuid NOT NULL REFERENCES users (id),
    sent_at        timestamptz NOT NULL DEFAULT now(),
    received_by    uuid REFERENCES users (id),
    received_at    timestamptz,
    UNIQUE (from_store_id, number),
    CHECK (from_store_id <> to_store_id),
    FOREIGN KEY (from_store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (to_store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE
);
CREATE TABLE retail_transfer_lines (
    transfer_id     uuid NOT NULL REFERENCES retail_transfers (id) ON DELETE CASCADE,
    product_id      uuid NOT NULL REFERENCES retail_products (id),
    sent_milli      bigint NOT NULL CHECK (sent_milli > 0),
    received_milli  bigint,
    unit_cost       bigint NOT NULL DEFAULT 0,
    batches         jsonb NOT NULL DEFAULT '[]', -- what left the batches: [{"batchNo","expiresOn","milli","cost"}]
    PRIMARY KEY (transfer_id, product_id)
);

-- +goose Down
DROP TABLE retail_transfer_lines, retail_transfers, retail_count_lines, retail_counts, retail_purchase_return_lines,
    retail_purchase_returns, retail_grn_lines, retail_grns, retail_purchase_order_lines, retail_purchase_orders,
    retail_customer_price_lists, retail_price_list_items, retail_price_lists, retail_promotions, retail_held_bills,
    retail_sale_line_batches;
ALTER TABLE retail_stock_movements DROP COLUMN batch_id, DROP COLUMN ref_id, DROP COLUMN ref_type,
    DROP CONSTRAINT retail_stock_movements_reason_check,
    ADD CONSTRAINT retail_stock_movements_reason_check CHECK (reason IN ('sale', 'refund', 'receive', 'count', 'damage', 'return', 'correction'));
ALTER TABLE retail_sales DROP COLUMN exchange_of, DROP COLUMN coupon_codes, DROP COLUMN promo_discount;
ALTER TABLE retail_sale_lines DROP COLUMN gross, DROP COLUMN promotions, DROP COLUMN promo_discount, DROP COLUMN attributes, DROP COLUMN mrp,
    DROP COLUMN pack_price, DROP COLUMN pack_count, DROP COLUMN pack_milli, DROP COLUMN pack_label;
DROP TABLE retail_batches, retail_product_barcodes;
ALTER TABLE retail_products DROP COLUMN attributes, DROP COLUMN variant_options, DROP COLUMN parent_id,
    DROP COLUMN track_batches, DROP COLUMN plu, DROP COLUMN mrp;
ALTER TABLE retail_store_counters DROP COLUMN next_transfer_no, DROP COLUMN next_count_no, DROP COLUMN next_return_no,
    DROP COLUMN next_grn_no, DROP COLUMN next_po_no;
ALTER TABLE retail_settings DROP COLUMN expired_policy, DROP COLUMN near_expiry_days, DROP COLUMN scale_decimals,
    DROP COLUMN scale_embeds, DROP COLUMN scale_item_digits, DROP COLUMN scale_prefixes;
