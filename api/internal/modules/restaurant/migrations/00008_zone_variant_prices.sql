-- +goose Up
-- Price zones for dishes sold by variant (half/full, sizes): a zone prices each variant; the rest sell at the
-- variant's menu price.
CREATE TABLE restaurant_zone_variant_prices (
    zone_id     uuid NOT NULL REFERENCES restaurant_price_zones (id) ON DELETE CASCADE,
    variant_id  uuid NOT NULL REFERENCES restaurant_item_variants (id) ON DELETE CASCADE,
    price       bigint NOT NULL CHECK (price >= 0),
    PRIMARY KEY (zone_id, variant_id)
);

-- +goose Down
DROP TABLE restaurant_zone_variant_prices;
