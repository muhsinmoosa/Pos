-- +goose Up
-- Phase 1 in retail: tax rates and tax codes on products, customers on sales (credit, place of supply), tax stored
-- per line with its components (so old invoices never change when rates do), bill discounts, round-off, refunds
-- numbered as credit notes, manager approvals.

ALTER TABLE retail_products
    ADD COLUMN tax_rate_id uuid REFERENCES tax_rates (id) ON DELETE SET NULL, -- NULL: legacy tax_rate_bps applies
    ADD COLUMN tax_code    text NOT NULL DEFAULT '';                          -- HSN / SAC or any country's code

ALTER TABLE retail_store_counters ADD COLUMN next_refund_no bigint NOT NULL DEFAULT 1;

-- Per-business retail settings. discount_approval_bps: manual discounts above this share of the bill need a
-- manager (10000 = never).
CREATE TABLE retail_settings (
    business_id            uuid PRIMARY KEY REFERENCES businesses (id) ON DELETE CASCADE,
    discount_approval_bps  integer NOT NULL DEFAULT 1000 CHECK (discount_approval_bps BETWEEN 0 AND 10000),
    updated_at             timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE retail_sales
    ADD COLUMN customer_id      uuid REFERENCES customers (id) ON DELETE SET NULL,
    ADD COLUMN customer_tax_id  text NOT NULL DEFAULT '',
    ADD COLUMN place_of_supply  text NOT NULL DEFAULT '',
    ADD COLUMN inter_region     boolean NOT NULL DEFAULT false,
    ADD COLUMN bill_discount    bigint NOT NULL DEFAULT 0,
    ADD COLUMN round_off        bigint NOT NULL DEFAULT 0,
    ADD COLUMN seller           jsonb,                         -- who sold, as printed on the invoice that day
    ADD COLUMN approved_by      uuid REFERENCES users (id);
CREATE INDEX retail_sales_customer_idx ON retail_sales (customer_id) WHERE customer_id IS NOT NULL;

ALTER TABLE retail_sale_lines
    ADD COLUMN tax_rate_id     uuid,
    ADD COLUMN tax_rate_name   text NOT NULL DEFAULT '',
    ADD COLUMN tax_code        text NOT NULL DEFAULT '',
    ADD COLUMN taxable         bigint NOT NULL DEFAULT 0,
    ADD COLUMN tax_components  jsonb NOT NULL DEFAULT '[]',   -- [{"name":"CGST","rateBps":900,"amount":123}]
    ADD COLUMN bill_discount   bigint NOT NULL DEFAULT 0,     -- this line's share of the bill discount
    ADD COLUMN unit_cost       bigint NOT NULL DEFAULT 0;     -- product cost when sold, for margins
UPDATE retail_sale_lines SET taxable = total - tax,
    tax_components = CASE WHEN tax_rate_bps > 0
        THEN jsonb_build_array(jsonb_build_object('name', 'Tax', 'rateBps', tax_rate_bps, 'amount', tax)) ELSE '[]' END,
    tax_rate_name = CASE WHEN tax_rate_bps > 0 THEN 'Tax' ELSE 'No tax' END;

ALTER TABLE retail_sale_payments DROP CONSTRAINT retail_sale_payments_method_check,
    ADD CONSTRAINT retail_sale_payments_method_check CHECK (method IN ('cash', 'card', 'upi', 'other', 'account', 'exchange'));

ALTER TABLE retail_refunds DROP CONSTRAINT retail_refunds_method_check,
    ADD CONSTRAINT retail_refunds_method_check CHECK (method IN ('cash', 'card', 'upi', 'other', 'account', 'exchange')),
    ADD COLUMN number       bigint,
    ADD COLUMN taxable      bigint NOT NULL DEFAULT 0,
    ADD COLUMN round_off    bigint NOT NULL DEFAULT 0,  -- the sale's round-off, given back with its last refund
    ADD COLUMN credited     bigint NOT NULL DEFAULT 0,  -- exchanges: the part put toward the new sale
    ADD COLUMN approved_by  uuid REFERENCES users (id);
UPDATE retail_refunds SET taxable = amount - tax;
UPDATE retail_refunds r SET number = x.n FROM (
    SELECT r.id, row_number() OVER (PARTITION BY s.store_id ORDER BY r.created_at, r.id) AS n
    FROM retail_refunds r JOIN retail_sales s ON s.id = r.sale_id) x WHERE x.id = r.id;
UPDATE retail_store_counters c SET next_refund_no = COALESCE((
    SELECT max(r.number) + 1 FROM retail_refunds r JOIN retail_sales s ON s.id = r.sale_id WHERE s.store_id = c.store_id), 1);

ALTER TABLE retail_refund_lines
    ADD COLUMN taxable     bigint NOT NULL DEFAULT 0,
    ADD COLUMN components  jsonb NOT NULL DEFAULT '[]';
UPDATE retail_refund_lines SET taxable = amount - tax;

-- +goose Down
ALTER TABLE retail_refund_lines DROP COLUMN components, DROP COLUMN taxable;
ALTER TABLE retail_refunds DROP COLUMN approved_by, DROP COLUMN credited, DROP COLUMN round_off, DROP COLUMN taxable,
    DROP COLUMN number, DROP CONSTRAINT retail_refunds_method_check,
    ADD CONSTRAINT retail_refunds_method_check CHECK (method IN ('cash', 'card', 'upi', 'other'));
ALTER TABLE retail_sale_payments DROP CONSTRAINT retail_sale_payments_method_check,
    ADD CONSTRAINT retail_sale_payments_method_check CHECK (method IN ('cash', 'card', 'upi', 'other'));
ALTER TABLE retail_sale_lines DROP COLUMN unit_cost, DROP COLUMN bill_discount, DROP COLUMN tax_components,
    DROP COLUMN taxable, DROP COLUMN tax_code, DROP COLUMN tax_rate_name, DROP COLUMN tax_rate_id;
ALTER TABLE retail_sales DROP COLUMN approved_by, DROP COLUMN seller, DROP COLUMN round_off, DROP COLUMN bill_discount,
    DROP COLUMN inter_region, DROP COLUMN place_of_supply, DROP COLUMN customer_tax_id, DROP COLUMN customer_id;
DROP TABLE retail_settings;
ALTER TABLE retail_store_counters DROP COLUMN next_refund_no;
ALTER TABLE retail_products DROP COLUMN tax_code, DROP COLUMN tax_rate_id;
