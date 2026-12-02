-- +goose Up
-- Phase 1 in the restaurant: tax rates with components (any country), tax codes (HSN/SAC), customers and credit,
-- invoice numbers, round-off, service and packaging charges, tips, manager approvals. Lines keep the tax worked
-- out for them, so bills and reports never recompute old orders.

-- Outlet settings (the row also holds the counters).
ALTER TABLE restaurant_settings
    ADD COLUMN next_invoice_no          bigint NOT NULL DEFAULT 1,
    ADD COLUMN service_charge_bps       integer NOT NULL DEFAULT 0 CHECK (service_charge_bps BETWEEN 0 AND 5000),
    ADD COLUMN service_charge_types     text[] NOT NULL DEFAULT '{dine_in}',  -- order types it applies to by default
    ADD COLUMN service_charge_rate_id   uuid REFERENCES tax_rates (id),       -- its tax; null = not taxed
    ADD COLUMN service_charge_tax_code  text NOT NULL DEFAULT '',             -- SAC
    ADD COLUMN discount_approval_bps    integer NOT NULL DEFAULT 1000 CHECK (discount_approval_bps BETWEEN 0 AND 10000),
    ADD COLUMN qr_ordering              boolean NOT NULL DEFAULT false;

ALTER TABLE restaurant_items
    ADD COLUMN tax_rate_id       uuid REFERENCES tax_rates (id),    -- null: the legacy tax_rate_bps
    ADD COLUMN tax_code          text NOT NULL DEFAULT '',          -- HSN / SAC
    ADD COLUMN packaging_charge  bigint NOT NULL DEFAULT 0 CHECK (packaging_charge >= 0); -- per portion, takeaway/delivery

ALTER TABLE restaurant_orders
    ADD COLUMN customer_id          uuid REFERENCES customers (id),
    ADD COLUMN invoice_no           bigint,                          -- given when the bill is first printed
    ADD COLUMN charges              bigint NOT NULL DEFAULT 0,       -- service + packaging, tax included
    ADD COLUMN round_off            bigint NOT NULL DEFAULT 0,
    ADD COLUMN tips                 bigint NOT NULL DEFAULT 0,       -- not revenue
    ADD COLUMN service_charge_bps   integer NOT NULL DEFAULT 0 CHECK (service_charge_bps BETWEEN 0 AND 5000),
    ADD COLUMN service_charge_rate  jsonb,                           -- tax.Rate snapshot
    ADD COLUMN seller_region        text NOT NULL DEFAULT '',
    ADD COLUMN place_of_supply      text NOT NULL DEFAULT '',
    ADD COLUMN inter_region         boolean NOT NULL DEFAULT false,
    ADD COLUMN parent_id            uuid REFERENCES restaurant_orders (id),  -- a check split off this order
    ADD COLUMN merged_into          uuid REFERENCES restaurant_orders (id);
CREATE UNIQUE INDEX restaurant_orders_invoice_key ON restaurant_orders (store_id, invoice_no) WHERE invoice_no IS NOT NULL;
CREATE INDEX restaurant_orders_closed_idx ON restaurant_orders (business_id, closed_at) WHERE status = 'paid';
CREATE INDEX restaurant_orders_parent_idx ON restaurant_orders (parent_id) WHERE parent_id IS NOT NULL;

ALTER TABLE restaurant_order_lines
    ADD COLUMN tax_rate         jsonb,                          -- tax.Rate snapshot; null: tax_rate_bps as one component
    ADD COLUMN tax_code         text NOT NULL DEFAULT '',
    ADD COLUMN packaging        bigint NOT NULL DEFAULT 0,      -- per unit
    ADD COLUMN discount         bigint NOT NULL DEFAULT 0,
    ADD COLUMN taxable          bigint,
    ADD COLUMN tax              bigint,
    ADD COLUMN total            bigint,
    ADD COLUMN tax_components   jsonb;                          -- []tax.Amount

-- Service and packaging charges of an order, worked out with its lines.
CREATE TABLE restaurant_order_charges (
    order_id        uuid NOT NULL REFERENCES restaurant_orders (id) ON DELETE CASCADE,
    kind            text NOT NULL CHECK (kind IN ('service', 'packaging')),
    name            text NOT NULL,
    rate_bps        integer NOT NULL DEFAULT 0,
    tax_code        text NOT NULL DEFAULT '',
    taxable         bigint NOT NULL,
    tax             bigint NOT NULL,
    total           bigint NOT NULL,
    tax_components  jsonb NOT NULL DEFAULT '[]',
    PRIMARY KEY (order_id, kind)
);

ALTER TABLE restaurant_payments
    DROP CONSTRAINT restaurant_payments_method_check,
    ADD CONSTRAINT restaurant_payments_method_check CHECK (method IN ('cash', 'card', 'upi', 'online', 'account', 'other')),
    ADD COLUMN tip     bigint NOT NULL DEFAULT 0 CHECK (tip >= 0),
    ADD COLUMN change  bigint NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE restaurant_payments DROP COLUMN tip, DROP COLUMN change, DROP CONSTRAINT restaurant_payments_method_check,
    ADD CONSTRAINT restaurant_payments_method_check CHECK (method IN ('cash', 'card', 'upi', 'online', 'other'));
DROP TABLE restaurant_order_charges;
ALTER TABLE restaurant_order_lines DROP COLUMN tax_rate, DROP COLUMN tax_code, DROP COLUMN packaging, DROP COLUMN discount,
    DROP COLUMN taxable, DROP COLUMN tax, DROP COLUMN total, DROP COLUMN tax_components;
DROP INDEX restaurant_orders_invoice_key, restaurant_orders_closed_idx, restaurant_orders_parent_idx;
ALTER TABLE restaurant_orders DROP COLUMN customer_id, DROP COLUMN invoice_no, DROP COLUMN charges, DROP COLUMN round_off,
    DROP COLUMN tips, DROP COLUMN service_charge_bps, DROP COLUMN service_charge_rate, DROP COLUMN seller_region,
    DROP COLUMN place_of_supply, DROP COLUMN inter_region, DROP COLUMN parent_id, DROP COLUMN merged_into;
ALTER TABLE restaurant_items DROP COLUMN tax_rate_id, DROP COLUMN tax_code, DROP COLUMN packaging_charge;
ALTER TABLE restaurant_settings DROP COLUMN next_invoice_no, DROP COLUMN service_charge_bps, DROP COLUMN service_charge_types,
    DROP COLUMN service_charge_rate_id, DROP COLUMN service_charge_tax_code, DROP COLUMN discount_approval_bps, DROP COLUMN qr_ordering;
