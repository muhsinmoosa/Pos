-- +goose Up
-- Core tables only: people, businesses, locations, staff, enabled modules, the OpenFGA outbox. Industry tables
-- (retail_*, hotel_*…) live in each module's own migrations (internal/modules/<id>/migrations).
-- Conventions: money = bigint minor units of the business currency; tax rates = basis points;
-- users.id = Kratos identity ID = OAuth subject.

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

-- Modules a business has turned on (module IDs from the API's registry: retail, hotel…).
CREATE TABLE business_modules (
    business_id uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    module      text NOT NULL CHECK (module ~ '^[a-z][a-z0-9]{1,19}$'),
    enabled_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, module)
);

-- A location of a business: a shop, a branch, a hotel property…
CREATE TABLE stores (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    code         text NOT NULL CHECK (code ~ '^[A-Z0-9]{1,8}$'),
    address      text NOT NULL DEFAULT '',
    phone        text NOT NULL DEFAULT '',
    timezone     text NOT NULL DEFAULT 'UTC',
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, code),
    UNIQUE (id, business_id)
);

-- Store roles: core "manager" plus roles modules add (cashier, receptionist…), validated by the registry.
-- One row per role: a person can be receptionist and cashier in the same hotel.
CREATE TABLE store_members (
    store_id    uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role        text NOT NULL CHECK (role ~ '^[a-z_]{2,30}$'),
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (store_id, user_id, role)
);
CREATE INDEX store_members_user_idx ON store_members (user_id);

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
DROP TABLE fga_outbox, store_members, stores, business_modules, business_members, businesses, users;
