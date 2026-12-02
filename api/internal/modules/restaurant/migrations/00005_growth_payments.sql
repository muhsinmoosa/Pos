-- +goose Up
-- Growth: paying with loyalty points and gift vouchers, payments taken on a terminal or UPI QR (payment intents), and
-- the points an order earned.
ALTER TABLE restaurant_payments
    DROP CONSTRAINT restaurant_payments_method_check,
    ADD CONSTRAINT restaurant_payments_method_check
        CHECK (method IN ('cash', 'card', 'upi', 'online', 'account', 'points', 'voucher', 'other')),
    ADD COLUMN intent_id uuid;                        -- core payment_intents: the terminal or QR payment it was
ALTER TABLE restaurant_orders ADD COLUMN points_earned bigint NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE restaurant_orders DROP COLUMN points_earned;
ALTER TABLE restaurant_payments DROP COLUMN intent_id, DROP CONSTRAINT restaurant_payments_method_check,
    ADD CONSTRAINT restaurant_payments_method_check CHECK (method IN ('cash', 'card', 'upi', 'online', 'account', 'other'));
