-- +goose Up
-- Reversals of a sale's points remember the sale and what they undo, so several partial refunds add up to exactly
-- what was earned or redeemed (each refund takes the cumulative share minus what earlier refunds already did).
-- A reversal may be 0 points (a small refund whose share rounds down) so its spend still counts later.
ALTER TABLE loyalty_ledger
    ADD COLUMN orig_ref_id text NOT NULL DEFAULT '',
    ADD COLUMN undoes text NOT NULL DEFAULT '' CHECK (undoes IN ('', 'earn', 'redeem')),
    DROP CONSTRAINT loyalty_ledger_points_check,
    ADD CONSTRAINT loyalty_ledger_points_check CHECK (points <> 0 OR kind = 'reverse');
CREATE INDEX loyalty_ledger_orig_idx ON loyalty_ledger (customer_id, ref_module, orig_ref_id) WHERE orig_ref_id <> '';

-- +goose Down
DELETE FROM loyalty_ledger WHERE points = 0;
DROP INDEX loyalty_ledger_orig_idx;
ALTER TABLE loyalty_ledger DROP COLUMN orig_ref_id, DROP COLUMN undoes,
    DROP CONSTRAINT loyalty_ledger_points_check, ADD CONSTRAINT loyalty_ledger_points_check CHECK (points <> 0);
