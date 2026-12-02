-- +goose Up
-- Refunds of paid bills (credit notes with their own series), central kitchens (indents from outlets, dispatches
-- and receipts with discrepancies) and the customer an online order earned points for.

ALTER TABLE restaurant_settings
    ADD COLUMN next_credit_note_no  bigint NOT NULL DEFAULT 1,
    ADD COLUMN next_indent_no       bigint NOT NULL DEFAULT 1,
    ADD COLUMN next_transfer_no     bigint NOT NULL DEFAULT 1,
    ADD COLUMN central_kitchen      boolean NOT NULL DEFAULT false;   -- makes food for the business's other outlets

-- Refunds ---------------------------------------------------------------------------------------------------------

ALTER TABLE restaurant_orders
    ADD COLUMN refunded             bigint NOT NULL DEFAULT 0,        -- credit notes so far
    ADD COLUMN loyalty_customer_id  uuid REFERENCES customers (id);   -- online orders: matched by the platform's phone
ALTER TABLE restaurant_order_lines ADD COLUMN refunded_quantity_milli bigint NOT NULL DEFAULT 0;

-- A refund is a credit note against a paid bill. Its ID is made by the client (resending is a no-op).
CREATE TABLE restaurant_refunds (
    id            uuid PRIMARY KEY,
    order_id      uuid NOT NULL REFERENCES restaurant_orders (id),
    store_id      uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    business_id   uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    number        bigint NOT NULL,                                   -- the outlet's credit note series
    amount        bigint NOT NULL,                                   -- tax and round-off included
    taxable       bigint NOT NULL,
    tax           bigint NOT NULL,
    round_off     bigint NOT NULL DEFAULT 0,                         -- the last refund of a bill gives it back
    method        text NOT NULL CHECK (method IN ('cash', 'card', 'upi', 'account', 'points', 'voucher', 'other')),
    voucher_code  text NOT NULL DEFAULT '',                          -- store credit issued or voucher refilled
    reason        text NOT NULL,
    user_id       uuid REFERENCES users (id),
    approved_by   uuid REFERENCES users (id),
    created_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, number)
);
CREATE INDEX restaurant_refunds_order_idx ON restaurant_refunds (order_id);
CREATE INDEX restaurant_refunds_business_idx ON restaurant_refunds (business_id, created_at);

-- What a refund gives back of each bill line or charge (service, packaging).
CREATE TABLE restaurant_refund_lines (
    refund_id       uuid NOT NULL REFERENCES restaurant_refunds (id) ON DELETE CASCADE,
    position        integer NOT NULL,
    line_id         uuid REFERENCES restaurant_order_lines (id),
    charge_kind     text CHECK (charge_kind IN ('service', 'packaging')),
    name            text NOT NULL,
    tax_code        text NOT NULL DEFAULT '',
    quantity_milli  bigint NOT NULL DEFAULT 0,                       -- 0: a share of the amount, not whole portions
    amount          bigint NOT NULL,
    taxable         bigint NOT NULL,
    tax             bigint NOT NULL,
    components      jsonb NOT NULL DEFAULT '[]',
    PRIMARY KEY (refund_id, position),
    CHECK ((line_id IS NULL) <> (charge_kind IS NULL))
);

-- Central kitchen -------------------------------------------------------------------------------------------------

-- An outlet asks a central kitchen for ingredients or prep items.
CREATE TABLE restaurant_indents (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    store_id     uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,   -- the outlet asking
    kitchen_id   uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,   -- the central kitchen
    number       bigint NOT NULL,                                          -- the outlet's indent series
    status       text NOT NULL DEFAULT 'requested'
                 CHECK (status IN ('requested', 'approved', 'rejected', 'dispatched', 'received', 'cancelled')),
    needed_by    date,
    note         text NOT NULL DEFAULT '',
    reply        text NOT NULL DEFAULT '',                                 -- the kitchen's note (why rejected…)
    created_by   uuid REFERENCES users (id),
    approved_by  uuid REFERENCES users (id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (store_id, number),
    CHECK (store_id <> kitchen_id)
);
CREATE INDEX restaurant_indents_kitchen_idx ON restaurant_indents (kitchen_id, created_at DESC);
CREATE INDEX restaurant_indents_store_idx ON restaurant_indents (store_id, created_at DESC);

CREATE TABLE restaurant_indent_lines (
    indent_id       uuid NOT NULL REFERENCES restaurant_indents (id) ON DELETE CASCADE,
    ingredient_id   uuid NOT NULL REFERENCES restaurant_ingredients (id),
    requested_milli bigint NOT NULL CHECK (requested_milli > 0),
    approved_milli  bigint CHECK (approved_milli >= 0),
    position        integer NOT NULL,
    PRIMARY KEY (indent_id, ingredient_id)
);

-- Stock sent from a central kitchen to an outlet, valued at cost when it left.
CREATE TABLE restaurant_kitchen_transfers (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id     uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    from_store_id   uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    to_store_id     uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    indent_id       uuid REFERENCES restaurant_indents (id),
    number          bigint NOT NULL,                                       -- the kitchen's transfer series
    status          text NOT NULL DEFAULT 'dispatched' CHECK (status IN ('dispatched', 'received')),
    value           bigint NOT NULL DEFAULT 0,                             -- sent, at cost
    received_value  bigint NOT NULL DEFAULT 0,
    note            text NOT NULL DEFAULT '',
    receive_note    text NOT NULL DEFAULT '',
    dispatched_by   uuid REFERENCES users (id),
    received_by     uuid REFERENCES users (id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    received_at     timestamptz,
    UNIQUE (from_store_id, number),
    CHECK (from_store_id <> to_store_id)
);
CREATE INDEX restaurant_kitchen_transfers_from_idx ON restaurant_kitchen_transfers (from_store_id, created_at DESC);
CREATE INDEX restaurant_kitchen_transfers_to_idx ON restaurant_kitchen_transfers (to_store_id, created_at DESC);
CREATE UNIQUE INDEX restaurant_kitchen_transfers_indent_key ON restaurant_kitchen_transfers (indent_id) WHERE indent_id IS NOT NULL;

CREATE TABLE restaurant_kitchen_transfer_lines (
    transfer_id     uuid NOT NULL REFERENCES restaurant_kitchen_transfers (id) ON DELETE CASCADE,
    ingredient_id   uuid NOT NULL REFERENCES restaurant_ingredients (id),
    sent_milli      bigint NOT NULL CHECK (sent_milli > 0),
    received_milli  bigint CHECK (received_milli >= 0),
    unit_cost       bigint NOT NULL,                                       -- per unit, when it left
    note            text NOT NULL DEFAULT '',                              -- why less (or more) arrived
    position        integer NOT NULL,
    PRIMARY KEY (transfer_id, ingredient_id)
);

ALTER TABLE restaurant_stock_movements
    DROP CONSTRAINT restaurant_stock_movements_reason_check,
    ADD CONSTRAINT restaurant_stock_movements_reason_check CHECK (reason IN ('kot', 'kot_cancelled', 'purchase', 'count',
        'waste', 'correction', 'production', 'production_use', 'transfer_out', 'transfer_in'));

-- +goose Down
ALTER TABLE restaurant_stock_movements DROP CONSTRAINT restaurant_stock_movements_reason_check;
DELETE FROM restaurant_stock_movements WHERE reason IN ('transfer_out', 'transfer_in');
ALTER TABLE restaurant_stock_movements ADD CONSTRAINT restaurant_stock_movements_reason_check CHECK (reason IN ('kot', 'kot_cancelled',
    'purchase', 'count', 'waste', 'correction', 'production', 'production_use'));
DROP TABLE restaurant_kitchen_transfer_lines, restaurant_kitchen_transfers, restaurant_indent_lines, restaurant_indents,
    restaurant_refund_lines, restaurant_refunds;
ALTER TABLE restaurant_order_lines DROP COLUMN refunded_quantity_milli;
ALTER TABLE restaurant_orders DROP COLUMN refunded, DROP COLUMN loyalty_customer_id;
ALTER TABLE restaurant_settings DROP COLUMN next_credit_note_no, DROP COLUMN next_indent_no, DROP COLUMN next_transfer_no,
    DROP COLUMN central_kitchen;
