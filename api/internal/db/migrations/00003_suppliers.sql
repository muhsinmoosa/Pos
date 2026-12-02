-- +goose Up
-- Suppliers are shared by every module (a restaurant buys vegetables, a shop buys stock). balance > 0 is what the
-- business owes them; purchase bills add to it, payments and returns take it down.
CREATE TABLE suppliers (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    phone        text NOT NULL DEFAULT '',
    email        text NOT NULL DEFAULT '',
    tax_id       text NOT NULL DEFAULT '',
    region       text NOT NULL DEFAULT '',
    address      text NOT NULL DEFAULT '',
    notes        text NOT NULL DEFAULT '',
    balance      bigint NOT NULL DEFAULT 0,
    archived     boolean NOT NULL DEFAULT false,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id)
);
CREATE INDEX suppliers_business_idx ON suppliers (business_id, lower(name));

CREATE TABLE supplier_ledger (
    id           bigserial PRIMARY KEY,
    supplier_id  uuid NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
    store_id     uuid REFERENCES stores (id) ON DELETE SET NULL,
    kind         text NOT NULL CHECK (kind IN ('bill', 'payment', 'return', 'adjustment')),
    amount       bigint NOT NULL CHECK (amount <> 0), -- > 0: we owe more
    balance      bigint NOT NULL,
    method       text NOT NULL DEFAULT '',
    ref_module   text NOT NULL DEFAULT '',
    ref_id       text NOT NULL DEFAULT '',
    ref_no       text NOT NULL DEFAULT '',
    note         text NOT NULL DEFAULT '',
    created_by   uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supplier_ledger_supplier_idx ON supplier_ledger (supplier_id, id);

-- +goose Down
DROP TABLE supplier_ledger, suppliers;
