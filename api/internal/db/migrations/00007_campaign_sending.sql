-- +goose Up
-- A recipient is marked 'sending' (and committed) before their message leaves, so a server that stops mid-send
-- never sends the same offer twice.
ALTER TABLE campaign_recipients DROP CONSTRAINT campaign_recipients_status_check;
ALTER TABLE campaign_recipients ADD CONSTRAINT campaign_recipients_status_check
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped', 'cancelled'));
DROP INDEX campaign_recipients_pending_idx;
CREATE INDEX campaign_recipients_pending_idx ON campaign_recipients (campaign_id) WHERE status IN ('pending', 'sending');

-- +goose Down
UPDATE campaign_recipients SET status = 'failed' WHERE status = 'sending';
DROP INDEX campaign_recipients_pending_idx;
CREATE INDEX campaign_recipients_pending_idx ON campaign_recipients (campaign_id) WHERE status = 'pending';
ALTER TABLE campaign_recipients DROP CONSTRAINT campaign_recipients_status_check;
ALTER TABLE campaign_recipients ADD CONSTRAINT campaign_recipients_status_check
    CHECK (status IN ('pending', 'sent', 'failed', 'skipped', 'cancelled'));
