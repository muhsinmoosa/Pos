-- +goose Up
-- Growth payments: loyalty points, gift vouchers and store credit, UPI QR / card terminal payment intents.

ALTER TABLE retail_sale_payments DROP CONSTRAINT retail_sale_payments_method_check,
    ADD CONSTRAINT retail_sale_payments_method_check CHECK (method IN ('cash', 'card', 'upi', 'other', 'account', 'exchange', 'points', 'voucher')),
    ADD COLUMN voucher_code  text NOT NULL DEFAULT '',
    ADD COLUMN intent_id     text NOT NULL DEFAULT '';   -- core payment intent (UPI QR, card terminal)

ALTER TABLE retail_sales ADD COLUMN points_earned bigint NOT NULL DEFAULT 0;

ALTER TABLE retail_refunds DROP CONSTRAINT retail_refunds_method_check,
    ADD CONSTRAINT retail_refunds_method_check CHECK (method IN ('cash', 'card', 'upi', 'other', 'account', 'exchange', 'points', 'voucher')),
    ADD COLUMN voucher_code  text NOT NULL DEFAULT '';   -- refunds to a voucher or as store credit: the code

-- +goose Down
ALTER TABLE retail_refunds DROP COLUMN voucher_code, DROP CONSTRAINT retail_refunds_method_check,
    ADD CONSTRAINT retail_refunds_method_check CHECK (method IN ('cash', 'card', 'upi', 'other', 'account', 'exchange'));
ALTER TABLE retail_sales DROP COLUMN points_earned;
ALTER TABLE retail_sale_payments DROP COLUMN intent_id, DROP COLUMN voucher_code, DROP CONSTRAINT retail_sale_payments_method_check,
    ADD CONSTRAINT retail_sale_payments_method_check CHECK (method IN ('cash', 'card', 'upi', 'other', 'account', 'exchange'));
