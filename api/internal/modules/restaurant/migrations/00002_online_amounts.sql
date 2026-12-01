-- +goose Up
-- Online orders keep the platform's own money: whether its line prices include tax (UrbanPiper sends pre-tax
-- prices), and its order-level charges (packaging, delivery), discount and tax, for reconciling with settlements.
ALTER TABLE restaurant_orders
    ADD COLUMN prices_include_tax boolean,                 -- null: the business setting
    ADD COLUMN platform_charges   bigint NOT NULL DEFAULT 0,
    ADD COLUMN platform_discount  bigint NOT NULL DEFAULT 0,
    ADD COLUMN platform_tax       bigint;

-- +goose Down
ALTER TABLE restaurant_orders DROP COLUMN prices_include_tax, DROP COLUMN platform_charges, DROP COLUMN platform_discount,
    DROP COLUMN platform_tax;
