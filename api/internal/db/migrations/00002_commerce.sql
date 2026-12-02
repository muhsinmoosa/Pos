-- +goose Up
-- Shared commerce pieces every module uses: tax setup, legal details, customers and their credit, cash shifts,
-- manager PINs and the audit log. Modules write into these through business.Service helpers.

-- Legal and tax details printed on invoices. Country is ISO 3166-1 alpha-2; region is the state/province code used
-- for place of supply (India: GST state code such as "32" for Kerala). tax_id is GSTIN, VAT number, EIN…
ALTER TABLE businesses
    ADD COLUMN country       text NOT NULL DEFAULT '' CHECK (country = '' OR country ~ '^[A-Z]{2}$'),
    ADD COLUMN legal_name    text NOT NULL DEFAULT '',
    ADD COLUMN tax_id        text NOT NULL DEFAULT '',
    ADD COLUMN tax_id_label  text NOT NULL DEFAULT 'Tax ID',
    ADD COLUMN region        text NOT NULL DEFAULT '',
    ADD COLUMN address       text NOT NULL DEFAULT '',
    ADD COLUMN food_licence  text NOT NULL DEFAULT '',
    ADD COLUMN round_to      integer NOT NULL DEFAULT 0 CHECK (round_to >= 0); -- bill round-off step in minor units (100 = whole rupee), 0 = none

-- A location can have its own registration (one GSTIN per state in India) and licence.
ALTER TABLE stores
    ADD COLUMN region        text NOT NULL DEFAULT '',
    ADD COLUMN tax_id        text NOT NULL DEFAULT '',
    ADD COLUMN food_licence  text NOT NULL DEFAULT '',
    ADD COLUMN require_shift boolean NOT NULL DEFAULT false;

-- A tax rate is a named set of components. Inside the seller's region the components apply (CGST 9% + SGST 9%);
-- when the buyer is in another region and inter-region components are set, those apply instead (IGST 18%).
-- VAT or US sales tax is a single component. Each component is {"name": "CGST", "rateBps": 900}.
CREATE TABLE tax_rates (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    components   jsonb NOT NULL,
    inter_components jsonb,
    archived     boolean NOT NULL DEFAULT false,
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id)
);
CREATE INDEX tax_rates_business_idx ON tax_rates (business_id);

-- Customers are shared by every module of a business. balance > 0 means they owe us (credit / khata).
CREATE TABLE customers (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    phone        text NOT NULL DEFAULT '',
    email        text NOT NULL DEFAULT '',
    tax_id       text NOT NULL DEFAULT '',
    region       text NOT NULL DEFAULT '',
    address      text NOT NULL DEFAULT '',
    notes        text NOT NULL DEFAULT '',
    credit_limit bigint NOT NULL DEFAULT 0 CHECK (credit_limit >= 0), -- 0 = no credit
    balance      bigint NOT NULL DEFAULT 0,
    archived     boolean NOT NULL DEFAULT false,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id)
);
CREATE INDEX customers_business_idx ON customers (business_id, lower(name));
CREATE UNIQUE INDEX customers_phone_key ON customers (business_id, phone) WHERE phone <> '' AND NOT archived;

-- Every change to a customer's balance. amount > 0 adds to what they owe (a credit sale); < 0 reduces it.
CREATE TABLE customer_ledger (
    id           bigserial PRIMARY KEY,
    customer_id  uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    store_id     uuid REFERENCES stores (id) ON DELETE SET NULL,
    kind         text NOT NULL CHECK (kind IN ('charge', 'payment', 'refund', 'adjustment')),
    amount       bigint NOT NULL CHECK (amount <> 0),
    balance      bigint NOT NULL, -- after this entry
    method       text NOT NULL DEFAULT '',
    ref_module   text NOT NULL DEFAULT '',
    ref_id       text NOT NULL DEFAULT '',
    ref_no       text NOT NULL DEFAULT '',
    note         text NOT NULL DEFAULT '',
    created_by   uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_ledger_customer_idx ON customer_ledger (customer_id, id);

-- A shift at a till: opened with a cash float, closed with a count. Payments taken while it is open are recorded
-- in shift_payments, so the close (Z) report needs nothing from the modules.
CREATE TABLE shifts (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id       uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    register       text NOT NULL DEFAULT 'Main' CHECK (length(register) BETWEEN 1 AND 40),
    opened_by      uuid NOT NULL REFERENCES users (id),
    opened_at      timestamptz NOT NULL DEFAULT now(),
    opening_float  bigint NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
    closed_by      uuid REFERENCES users (id),
    closed_at      timestamptz,
    counted_cash   bigint,
    expected_cash  bigint,
    note           text NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX shifts_open_key ON shifts (store_id, opened_by) WHERE closed_at IS NULL;
CREATE INDEX shifts_store_idx ON shifts (store_id, opened_at DESC);

-- Money in and out during a shift. amount > 0 came in. kind: sale, refund, due (customer paid dues),
-- pay_in, pay_out (petty cash, supplier paid from the drawer).
CREATE TABLE shift_payments (
    id          bigserial PRIMARY KEY,
    shift_id    uuid NOT NULL REFERENCES shifts (id) ON DELETE CASCADE,
    kind        text NOT NULL CHECK (kind IN ('sale', 'refund', 'due', 'pay_in', 'pay_out')),
    method      text NOT NULL,
    amount      bigint NOT NULL,
    ref_module  text NOT NULL DEFAULT '',
    ref_id      text NOT NULL DEFAULT '',
    note        text NOT NULL DEFAULT '',
    created_by  uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shift_payments_shift_idx ON shift_payments (shift_id);

-- A person's approval PIN for one business: a manager types it on someone else's till to approve a void, discount
-- or refund. Stored as an HMAC so it can be looked up (and kept unique) without being readable.
CREATE TABLE staff_pins (
    business_id uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    pin_hash    text NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, user_id),
    UNIQUE (business_id, pin_hash)
);

-- Sensitive actions (voids, discounts, refunds, cancels, price changes, cash out), who did them and who approved.
CREATE TABLE audit_log (
    id           bigserial PRIMARY KEY,
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    store_id     uuid REFERENCES stores (id) ON DELETE SET NULL,
    user_id      uuid REFERENCES users (id) ON DELETE SET NULL,
    approved_by  uuid REFERENCES users (id) ON DELETE SET NULL,
    action       text NOT NULL,
    ref_module   text NOT NULL DEFAULT '',
    ref_id       text NOT NULL DEFAULT '',
    amount       bigint NOT NULL DEFAULT 0,
    detail       text NOT NULL DEFAULT '',
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_business_idx ON audit_log (business_id, created_at DESC);

-- +goose Down
DROP TABLE audit_log, staff_pins, shift_payments, shifts, customer_ledger, customers, tax_rates;
ALTER TABLE stores DROP COLUMN region, DROP COLUMN tax_id, DROP COLUMN food_licence, DROP COLUMN require_shift;
ALTER TABLE businesses DROP COLUMN country, DROP COLUMN legal_name, DROP COLUMN tax_id, DROP COLUMN tax_id_label,
    DROP COLUMN region, DROP COLUMN address, DROP COLUMN food_licence, DROP COLUMN round_to;
