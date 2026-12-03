-- +goose Up
-- Chain controls: what stores may change on their own, price zones, and promotions run by one store.

ALTER TABLE retail_settings
    ADD COLUMN store_prices      boolean NOT NULL DEFAULT true,    -- store managers set their own (store) prices
    ADD COLUMN store_promotions  boolean NOT NULL DEFAULT false;   -- store managers run promotions for their store

-- A promotion for one store (null: every store, set by head office).
ALTER TABLE retail_promotions ADD COLUMN store_id uuid REFERENCES stores (id) ON DELETE CASCADE;
CREATE INDEX retail_promotions_store_idx ON retail_promotions (store_id) WHERE store_id IS NOT NULL;

-- A price zone (city, region): its own price for some products. Till price = customer price list, else the store
-- price, else the zone price, else the product price.
CREATE TABLE retail_price_zones (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX retail_price_zones_name_key ON retail_price_zones (business_id, lower(name));

CREATE TABLE retail_zone_prices (
    zone_id     uuid NOT NULL REFERENCES retail_price_zones (id) ON DELETE CASCADE,
    product_id  uuid NOT NULL REFERENCES retail_products (id) ON DELETE CASCADE,
    price       bigint NOT NULL CHECK (price >= 0),
    PRIMARY KEY (zone_id, product_id)
);

-- The zone a store is in (at most one).
CREATE TABLE retail_store_zones (
    store_id     uuid PRIMARY KEY REFERENCES stores (id) ON DELETE CASCADE,
    zone_id      uuid NOT NULL REFERENCES retail_price_zones (id) ON DELETE CASCADE,
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE
);
CREATE INDEX retail_store_zones_zone_idx ON retail_store_zones (zone_id);

-- +goose Down
DROP TABLE retail_store_zones, retail_zone_prices, retail_price_zones;
DROP INDEX retail_promotions_store_idx;
ALTER TABLE retail_promotions DROP COLUMN store_id;
ALTER TABLE retail_settings DROP COLUMN store_prices, DROP COLUMN store_promotions;
