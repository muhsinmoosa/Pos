-- +goose Up
-- Offers by WhatsApp/SMS: a campaign is one message sent to a segment of customers who agreed to offers.
-- message_opt_in stays the consent to bills and reminders; marketing_opt_in is the separate consent to offers
-- (customers who had agreed to "bills and offers" keep both). Turning it off is the customer's opt-out.
ALTER TABLE customers
    ADD COLUMN marketing_opt_in  boolean NOT NULL DEFAULT false,
    ADD COLUMN birthday          date;
UPDATE customers SET marketing_opt_in = message_opt_in;

CREATE TABLE campaigns (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id        uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    client_id          uuid NOT NULL,                       -- the app's ID: sending twice makes one campaign
    name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    body               text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
    provider_template  text NOT NULL DEFAULT '',            -- approved WhatsApp template, when the channel needs one
    language           text NOT NULL DEFAULT 'en',
    segment            jsonb NOT NULL DEFAULT '{}',         -- the filters used (kept for the record)
    voucher_amount     bigint NOT NULL DEFAULT 0 CHECK (voucher_amount >= 0), -- > 0: a gift voucher per recipient
    voucher_days       integer NOT NULL DEFAULT 0 CHECK (voucher_days BETWEEN 0 AND 3650),
    status             text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'done', 'cancelled')),
    recipients         integer NOT NULL DEFAULT 0,
    sent               integer NOT NULL DEFAULT 0,
    failed             integer NOT NULL DEFAULT 0,
    skipped            integer NOT NULL DEFAULT 0,
    created_by         uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),
    finished_at        timestamptz,
    UNIQUE (business_id, client_id)
);
CREATE INDEX campaigns_business_idx ON campaigns (business_id, created_at DESC);

-- The customers a campaign was sent to, chosen when it was created. The background sender works through the
-- pending ones a few at a time.
CREATE TABLE campaign_recipients (
    campaign_id   uuid NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
    customer_id   uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped', 'cancelled')),
    voucher_code  text NOT NULL DEFAULT '',
    message_id    bigint REFERENCES message_log (id) ON DELETE SET NULL,
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (campaign_id, customer_id)
);
CREATE INDEX campaign_recipients_pending_idx ON campaign_recipients (campaign_id) WHERE status = 'pending';

-- +goose Down
DROP TABLE campaign_recipients;
DROP TABLE campaigns;
ALTER TABLE customers DROP COLUMN marketing_opt_in, DROP COLUMN birthday;
