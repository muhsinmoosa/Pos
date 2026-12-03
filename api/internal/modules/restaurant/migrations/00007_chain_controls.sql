-- +goose Up
-- Chain controls: what outlets may change on their own, and price zones (a price list per zone of outlets).

-- Head office's rules for every outlet. No row = outlets may set prices and switch dishes on and off.
CREATE TABLE restaurant_chain_settings (
    business_id    uuid PRIMARY KEY REFERENCES businesses (id) ON DELETE CASCADE,
    outlet_prices  boolean NOT NULL DEFAULT true,   -- outlet managers set their own dish prices
    outlet_switch  boolean NOT NULL DEFAULT true,   -- outlet managers switch dishes on and off (stock-outs)
    updated_at     timestamptz NOT NULL DEFAULT now()
);

-- A price zone (city, airport, highway…): its own price for some dishes; the rest sell at the menu price.
CREATE TABLE restaurant_price_zones (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX restaurant_price_zones_name_key ON restaurant_price_zones (business_id, lower(name));

CREATE TABLE restaurant_zone_prices (
    zone_id  uuid NOT NULL REFERENCES restaurant_price_zones (id) ON DELETE CASCADE,
    item_id  uuid NOT NULL REFERENCES restaurant_items (id) ON DELETE CASCADE,
    price    bigint NOT NULL CHECK (price >= 0),
    PRIMARY KEY (zone_id, item_id)
);

-- The zone an outlet is in (at most one). Outlet menu price = outlet override, else zone price, else menu price.
CREATE TABLE restaurant_outlet_zones (
    store_id     uuid PRIMARY KEY REFERENCES stores (id) ON DELETE CASCADE,
    zone_id      uuid NOT NULL REFERENCES restaurant_price_zones (id) ON DELETE CASCADE,
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE
);
CREATE INDEX restaurant_outlet_zones_zone_idx ON restaurant_outlet_zones (zone_id);

-- +goose Down
DROP TABLE restaurant_outlet_zones, restaurant_zone_prices, restaurant_price_zones, restaurant_chain_settings;
