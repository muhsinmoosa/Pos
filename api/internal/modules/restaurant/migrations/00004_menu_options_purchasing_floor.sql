-- +goose Up
-- Phase 3: variants and add-ons, combos, menus by time and channel, courses and seats, offline-safe KOTs, QR table
-- ordering, reservations and waitlist, ingredient purchasing, prep (semi-finished) items, wastage and stock counts.

-- Menu options -------------------------------------------------------------------------------------------------------

ALTER TABLE restaurant_items
    ADD COLUMN kind            text NOT NULL DEFAULT 'dish' CHECK (kind IN ('dish', 'combo')),
    ADD COLUMN channels        text[] NOT NULL DEFAULT '{}',   -- dine_in, takeaway, delivery, online; empty = every channel
    ADD COLUMN available_from  time,                           -- time of day at the outlet; both null = all day
    ADD COLUMN available_to    time;
ALTER TABLE restaurant_categories
    ADD COLUMN channels        text[] NOT NULL DEFAULT '{}',
    ADD COLUMN available_from  time,
    ADD COLUMN available_to    time;

-- Variants (half/full, sizes): the dish is sold as one of them, at its price. recipe_scale scales the recipe
-- (500 = half the ingredients).
CREATE TABLE restaurant_item_variants (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    item_id             uuid NOT NULL,
    business_id         uuid NOT NULL,
    name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    price               bigint NOT NULL CHECK (price >= 0),
    recipe_scale_milli  bigint NOT NULL DEFAULT 1000 CHECK (recipe_scale_milli > 0),
    position            integer NOT NULL DEFAULT 0,
    FOREIGN KEY (item_id, business_id) REFERENCES restaurant_items (id, business_id) ON DELETE CASCADE
);
CREATE INDEX restaurant_item_variants_item_idx ON restaurant_item_variants (item_id);

-- Add-on groups of a dish (toppings, extras) with how many may or must be chosen.
CREATE TABLE restaurant_addon_groups (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    item_id      uuid NOT NULL,
    business_id  uuid NOT NULL,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    min_select   integer NOT NULL DEFAULT 0 CHECK (min_select >= 0),
    max_select   integer NOT NULL DEFAULT 1 CHECK (max_select >= 1 AND max_select >= min_select),
    position     integer NOT NULL DEFAULT 0,
    FOREIGN KEY (item_id, business_id) REFERENCES restaurant_items (id, business_id) ON DELETE CASCADE
);
CREATE INDEX restaurant_addon_groups_item_idx ON restaurant_addon_groups (item_id);

CREATE TABLE restaurant_addons (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id  uuid NOT NULL REFERENCES restaurant_addon_groups (id) ON DELETE CASCADE,
    name      text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    price     bigint NOT NULL DEFAULT 0 CHECK (price >= 0),
    position  integer NOT NULL DEFAULT 0
);
CREATE INDEX restaurant_addons_group_idx ON restaurant_addons (group_id);

-- A combo (kind = 'combo') is a set of dishes at one price.
CREATE TABLE restaurant_combo_parts (
    combo_id        uuid NOT NULL,
    item_id         uuid NOT NULL,
    business_id     uuid NOT NULL,
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    position        integer NOT NULL DEFAULT 0,
    PRIMARY KEY (combo_id, item_id),
    FOREIGN KEY (combo_id, business_id) REFERENCES restaurant_items (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (item_id, business_id) REFERENCES restaurant_items (id, business_id)
);

-- Order lines: what was chosen (snapshots, so menu edits don't change old orders), course and seat, guest lines.
ALTER TABLE restaurant_order_lines
    ADD COLUMN variant_id          uuid,
    ADD COLUMN modifiers           jsonb NOT NULL DEFAULT '[]',   -- [{id, name, group, price}]
    ADD COLUMN parts               jsonb NOT NULL DEFAULT '[]',   -- combo parts [{itemId, name, quantity}]
    ADD COLUMN recipe_scale_milli  bigint NOT NULL DEFAULT 1000,
    ADD COLUMN course              integer NOT NULL DEFAULT 0 CHECK (course BETWEEN 0 AND 9),  -- 0 = no course
    ADD COLUMN seat                integer NOT NULL DEFAULT 0 CHECK (seat BETWEEN 0 AND 50),   -- 0 = shared
    ADD COLUMN guest               boolean NOT NULL DEFAULT false,  -- ordered by the guest from the table's QR code
    ADD COLUMN accepted            boolean NOT NULL DEFAULT true;   -- guest lines wait for a waiter

ALTER TABLE restaurant_kots
    ADD COLUMN course      integer NOT NULL DEFAULT 0,
    ADD COLUMN request_id  uuid;                                    -- the client's ID for the send: retries are no-ops
CREATE INDEX restaurant_kots_request_idx ON restaurant_kots (order_id, request_id) WHERE request_id IS NOT NULL;

ALTER TABLE restaurant_payments ADD COLUMN client_id uuid UNIQUE;  -- offline-safe payments

-- QR table ordering: the code on the table carries this token.
ALTER TABLE restaurant_tables ADD COLUMN qr_token text UNIQUE;

-- Reservations and waitlist ----------------------------------------------------------------------------------------

CREATE TABLE restaurant_reservations (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id       uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    kind           text NOT NULL CHECK (kind IN ('reservation', 'waitlist')),
    name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    phone          text NOT NULL DEFAULT '',
    party_size     integer NOT NULL CHECK (party_size BETWEEN 1 AND 200),
    reserved_for   timestamptz,                          -- reservations
    quoted_wait    integer,                              -- waitlist: minutes quoted
    table_id       uuid,
    status         text NOT NULL CHECK (status IN ('booked', 'waiting', 'seated', 'cancelled', 'no_show')),
    notes          text NOT NULL DEFAULT '',
    order_id       uuid REFERENCES restaurant_orders (id) ON DELETE SET NULL,
    seated_at      timestamptz,
    created_by     uuid REFERENCES users (id),
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (table_id, store_id) REFERENCES restaurant_tables (id, store_id),
    CHECK ((kind = 'reservation') = (reserved_for IS NOT NULL))
);
CREATE INDEX restaurant_reservations_store_idx ON restaurant_reservations (store_id, COALESCE(reserved_for, created_at));

-- Purchasing ingredients from core suppliers -----------------------------------------------------------------------

ALTER TABLE restaurant_settings
    ADD COLUMN next_po_no   bigint NOT NULL DEFAULT 1,
    ADD COLUMN next_grn_no  bigint NOT NULL DEFAULT 1;

CREATE TABLE restaurant_purchase_orders (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id     uuid NOT NULL,
    business_id  uuid NOT NULL,
    number       bigint NOT NULL,
    supplier_id  uuid NOT NULL REFERENCES suppliers (id),
    status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'partial', 'received', 'cancelled')),
    expected_on  date,
    note         text NOT NULL DEFAULT '',
    total        bigint NOT NULL DEFAULT 0,
    created_by   uuid REFERENCES users (id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, number),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE
);

CREATE TABLE restaurant_purchase_order_lines (
    po_id           uuid NOT NULL REFERENCES restaurant_purchase_orders (id) ON DELETE CASCADE,
    ingredient_id   uuid NOT NULL REFERENCES restaurant_ingredients (id),
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    unit_cost       bigint NOT NULL CHECK (unit_cost >= 0),
    received_milli  bigint NOT NULL DEFAULT 0,
    position        integer NOT NULL,
    PRIMARY KEY (po_id, ingredient_id)
);

CREATE TABLE restaurant_goods_receipts (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id         uuid NOT NULL,
    business_id      uuid NOT NULL,
    number           bigint NOT NULL,
    supplier_id      uuid NOT NULL REFERENCES suppliers (id),
    po_id            uuid REFERENCES restaurant_purchase_orders (id),
    supplier_bill_no text NOT NULL DEFAULT '',
    subtotal         bigint NOT NULL,
    tax              bigint NOT NULL DEFAULT 0 CHECK (tax >= 0),
    total            bigint NOT NULL,
    note             text NOT NULL DEFAULT '',
    created_by       uuid REFERENCES users (id),
    created_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, number),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE
);

CREATE TABLE restaurant_goods_receipt_lines (
    receipt_id      uuid NOT NULL REFERENCES restaurant_goods_receipts (id) ON DELETE CASCADE,
    ingredient_id   uuid NOT NULL REFERENCES restaurant_ingredients (id),
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    unit_cost       bigint NOT NULL CHECK (unit_cost >= 0),
    amount          bigint NOT NULL,
    position        integer NOT NULL,
    PRIMARY KEY (receipt_id, ingredient_id)
);

-- Prep (semi-finished) items, production, wastage, stock counts ---------------------------------------------------

-- A prep ingredient (gravy, dough…) is made in batches from other ingredients: its recipe gives what one batch of
-- yield_milli uses.
ALTER TABLE restaurant_ingredients
    ADD COLUMN prep         boolean NOT NULL DEFAULT false,
    ADD COLUMN yield_milli  bigint NOT NULL DEFAULT 0 CHECK (yield_milli >= 0);

CREATE TABLE restaurant_prep_lines (
    prep_id         uuid NOT NULL,
    ingredient_id   uuid NOT NULL,
    business_id     uuid NOT NULL,
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    PRIMARY KEY (prep_id, ingredient_id),
    FOREIGN KEY (prep_id, business_id) REFERENCES restaurant_ingredients (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (ingredient_id, business_id) REFERENCES restaurant_ingredients (id, business_id),
    CHECK (prep_id <> ingredient_id)
);

CREATE TABLE restaurant_production (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id        uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    ingredient_id   uuid NOT NULL REFERENCES restaurant_ingredients (id),
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    cost            bigint NOT NULL,            -- of the inputs used
    note            text NOT NULL DEFAULT '',
    user_id         uuid REFERENCES users (id),
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX restaurant_production_store_idx ON restaurant_production (store_id, created_at DESC);

CREATE TABLE restaurant_wastage (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id        uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    ingredient_id   uuid REFERENCES restaurant_ingredients (id),
    item_id         uuid REFERENCES restaurant_items (id),    -- a wasted dish: its recipe is written off
    name            text NOT NULL,
    quantity_milli  bigint NOT NULL CHECK (quantity_milli > 0),
    reason          text NOT NULL CHECK (reason IN ('spoiled', 'expired', 'overcooked', 'dropped', 'returned', 'staff_meal', 'other')),
    cost            bigint NOT NULL,
    note            text NOT NULL DEFAULT '',
    user_id         uuid REFERENCES users (id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    CHECK ((ingredient_id IS NULL) <> (item_id IS NULL))
);
CREATE INDEX restaurant_wastage_store_idx ON restaurant_wastage (store_id, created_at DESC);

CREATE TABLE restaurant_stock_counts (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id    uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    note        text NOT NULL DEFAULT '',
    variance_cost bigint NOT NULL DEFAULT 0,
    user_id     uuid REFERENCES users (id),
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX restaurant_stock_counts_store_idx ON restaurant_stock_counts (store_id, created_at DESC);

CREATE TABLE restaurant_stock_count_lines (
    count_id        uuid NOT NULL REFERENCES restaurant_stock_counts (id) ON DELETE CASCADE,
    ingredient_id   uuid NOT NULL REFERENCES restaurant_ingredients (id),
    expected_milli  bigint NOT NULL,
    counted_milli   bigint NOT NULL,
    unit_cost       bigint NOT NULL,
    PRIMARY KEY (count_id, ingredient_id)
);

ALTER TABLE restaurant_stock_movements
    DROP CONSTRAINT restaurant_stock_movements_reason_check,
    ADD CONSTRAINT restaurant_stock_movements_reason_check CHECK (reason IN ('kot', 'kot_cancelled', 'purchase', 'count',
        'waste', 'correction', 'production', 'production_use'));

-- +goose Down
ALTER TABLE restaurant_stock_movements DROP CONSTRAINT restaurant_stock_movements_reason_check;
DELETE FROM restaurant_stock_movements WHERE reason IN ('production', 'production_use');
ALTER TABLE restaurant_stock_movements ADD CONSTRAINT restaurant_stock_movements_reason_check
    CHECK (reason IN ('kot', 'kot_cancelled', 'purchase', 'count', 'waste', 'correction'));
DROP TABLE restaurant_stock_count_lines, restaurant_stock_counts, restaurant_wastage, restaurant_production, restaurant_prep_lines,
    restaurant_goods_receipt_lines, restaurant_goods_receipts, restaurant_purchase_order_lines, restaurant_purchase_orders,
    restaurant_reservations, restaurant_combo_parts, restaurant_addons, restaurant_addon_groups, restaurant_item_variants;
ALTER TABLE restaurant_ingredients DROP COLUMN prep, DROP COLUMN yield_milli;
ALTER TABLE restaurant_settings DROP COLUMN next_po_no, DROP COLUMN next_grn_no;
ALTER TABLE restaurant_tables DROP COLUMN qr_token;
ALTER TABLE restaurant_payments DROP COLUMN client_id;
ALTER TABLE restaurant_kots DROP COLUMN course, DROP COLUMN request_id;
ALTER TABLE restaurant_order_lines DROP COLUMN variant_id, DROP COLUMN modifiers, DROP COLUMN parts, DROP COLUMN recipe_scale_milli,
    DROP COLUMN course, DROP COLUMN seat, DROP COLUMN guest, DROP COLUMN accepted;
ALTER TABLE restaurant_categories DROP COLUMN channels, DROP COLUMN available_from, DROP COLUMN available_to;
ALTER TABLE restaurant_items DROP COLUMN kind, DROP COLUMN channels, DROP COLUMN available_from, DROP COLUMN available_to;
