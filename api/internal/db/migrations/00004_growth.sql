-- +goose Up
-- Growth pieces every module can use: loyalty points, gift vouchers and store credit, messages to customers,
-- e-invoices (India IRN, Saudi ZATCA QR…), accounting export settings and payments started on a terminal or by UPI QR.
-- Modules call business.Service helpers inside their own transactions; they never write these tables directly.

-- Per-business settings of the growth features, one JSON object per area (validated by the API).
CREATE TABLE business_settings (
    business_id  uuid PRIMARY KEY REFERENCES businesses (id) ON DELETE CASCADE,
    loyalty      jsonb NOT NULL DEFAULT '{}',
    messaging    jsonb NOT NULL DEFAULT '{}',
    einvoice     jsonb NOT NULL DEFAULT '{}',
    accounting   jsonb NOT NULL DEFAULT '{}',
    payments     jsonb NOT NULL DEFAULT '{}',
    updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Loyalty points balance, and whether the customer agreed to receive messages (bills, offers) by WhatsApp/SMS.
ALTER TABLE customers
    ADD COLUMN points          bigint NOT NULL DEFAULT 0 CHECK (points >= 0),
    ADD COLUMN message_opt_in  boolean NOT NULL DEFAULT false;

-- Every change to a customer's points. Points earned (and positive adjustments) are lots that expire; using or
-- expiring points takes them from the oldest lot first (remaining).
CREATE TABLE loyalty_ledger (
    id           bigserial PRIMARY KEY,
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    customer_id  uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    store_id     uuid REFERENCES stores (id) ON DELETE SET NULL,
    kind         text NOT NULL CHECK (kind IN ('earn', 'redeem', 'reverse', 'adjust', 'expire')),
    points       bigint NOT NULL CHECK (points <> 0), -- > 0 added
    balance      bigint NOT NULL,                     -- after this entry
    amount       bigint NOT NULL DEFAULT 0,           -- earn: the spend; redeem: the money the points paid
    remaining    bigint NOT NULL DEFAULT 0 CHECK (remaining >= 0), -- lots: points not used or expired yet
    expires_at   timestamptz,
    ref_module   text NOT NULL DEFAULT '',
    ref_id       text NOT NULL DEFAULT '',
    ref_no       text NOT NULL DEFAULT '',
    note         text NOT NULL DEFAULT '',
    created_by   uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX loyalty_ledger_customer_idx ON loyalty_ledger (customer_id, id);
CREATE INDEX loyalty_ledger_lots_idx ON loyalty_ledger (customer_id, id) WHERE remaining > 0;

-- Gift vouchers (sold or given) and store credit (issued for a return). A code is spent like money (payment
-- method "voucher") until its balance is used up.
CREATE TABLE vouchers (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    code         text NOT NULL CHECK (code ~ '^[A-Z0-9-]{4,32}$'),
    kind         text NOT NULL CHECK (kind IN ('gift', 'store_credit')),
    customer_id  uuid REFERENCES customers (id) ON DELETE SET NULL,
    initial      bigint NOT NULL CHECK (initial > 0),
    balance      bigint NOT NULL CHECK (balance >= 0),
    sold         boolean NOT NULL DEFAULT false, -- paid for (money owed to the holder) rather than given away
    expires_at   timestamptz,
    voided       boolean NOT NULL DEFAULT false,
    store_id     uuid REFERENCES stores (id) ON DELETE SET NULL,
    ref_module   text NOT NULL DEFAULT '',
    ref_id       text NOT NULL DEFAULT '',
    note         text NOT NULL DEFAULT '',
    created_by   uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, code)
);
CREATE INDEX vouchers_business_idx ON vouchers (business_id, created_at DESC);

CREATE TABLE voucher_ledger (
    id           bigserial PRIMARY KEY,
    voucher_id   uuid NOT NULL REFERENCES vouchers (id) ON DELETE CASCADE,
    store_id     uuid REFERENCES stores (id) ON DELETE SET NULL,
    kind         text NOT NULL CHECK (kind IN ('issue', 'redeem', 'refund', 'void')),
    amount       bigint NOT NULL CHECK (amount <> 0), -- > 0 added to the balance
    balance      bigint NOT NULL,
    ref_module   text NOT NULL DEFAULT '',
    ref_id       text NOT NULL DEFAULT '',
    ref_no       text NOT NULL DEFAULT '',
    created_by   uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX voucher_ledger_voucher_idx ON voucher_ledger (voucher_id, id);

-- Money taken for vouchers sold at a till counts in the shift (not as sales).
ALTER TABLE shift_payments DROP CONSTRAINT shift_payments_kind_check;
ALTER TABLE shift_payments ADD CONSTRAINT shift_payments_kind_check
    CHECK (kind IN ('sale', 'refund', 'due', 'pay_in', 'pay_out', 'voucher'));

-- Message templates per business: key (receipt, dues_reminder…) and channel. body has {{placeholders}};
-- provider_template is the approved WhatsApp template name, when the channel needs one.
CREATE TABLE message_templates (
    business_id        uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    key                text NOT NULL CHECK (key ~ '^[a-z_]{1,40}$'),
    channel            text NOT NULL CHECK (channel IN ('whatsapp', 'sms')),
    body               text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
    provider_template  text NOT NULL DEFAULT '',
    language           text NOT NULL DEFAULT 'en',
    updated_at         timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, key, channel)
);

-- Every message sent (or not sent, and why).
CREATE TABLE message_log (
    id           bigserial PRIMARY KEY,
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    store_id     uuid REFERENCES stores (id) ON DELETE SET NULL,
    customer_id  uuid REFERENCES customers (id) ON DELETE SET NULL,
    channel      text NOT NULL,
    provider     text NOT NULL DEFAULT '',
    recipient    text NOT NULL DEFAULT '',
    template     text NOT NULL DEFAULT '',
    body         text NOT NULL DEFAULT '',
    status       text NOT NULL CHECK (status IN ('sent', 'failed', 'skipped')),
    error        text NOT NULL DEFAULT '',
    provider_id  text NOT NULL DEFAULT '',
    ref_module   text NOT NULL DEFAULT '',
    ref_id       text NOT NULL DEFAULT '',
    created_by   uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX message_log_business_idx ON message_log (business_id, id DESC);

-- E-invoices registered with a tax authority (India IRN through a GST Suvidha Provider) or made locally (Saudi
-- ZATCA simplified-invoice QR), one per module document.
CREATE TABLE einvoices (
    id                bigserial PRIMARY KEY,
    business_id       uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    store_id          uuid REFERENCES stores (id) ON DELETE SET NULL,
    module            text NOT NULL,
    document_id       text NOT NULL,
    document_no       text NOT NULL DEFAULT '',
    kind              text NOT NULL, -- in_irn, sa_zatca…
    provider          text NOT NULL DEFAULT '',
    status            text NOT NULL CHECK (status IN ('generated', 'cancelled', 'failed')),
    irn               text NOT NULL DEFAULT '',
    ack_no            text NOT NULL DEFAULT '',
    ack_date          timestamptz,
    signed_qr         text NOT NULL DEFAULT '', -- what the printed QR code holds
    eway_bill_no      text NOT NULL DEFAULT '',
    eway_bill_date    timestamptz,
    eway_valid_until  timestamptz,
    error             text NOT NULL DEFAULT '',
    created_by        uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, module, document_id)
);

-- A payment being taken on a card terminal or by a dynamic UPI QR. The module checks it succeeded (and marks it
-- used) in the transaction that records the sale's payment.
CREATE TABLE payment_intents (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    store_id      uuid NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
    method        text NOT NULL CHECK (method IN ('upi', 'card')),
    provider      text NOT NULL,
    amount        bigint NOT NULL CHECK (amount > 0),
    currency      text NOT NULL,
    status        text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'cancelled')),
    ref_module    text NOT NULL DEFAULT '',
    ref_id        text NOT NULL DEFAULT '',
    ref_no        text NOT NULL DEFAULT '',
    link          text NOT NULL DEFAULT '', -- upi://pay… for a QR
    provider_ref  text NOT NULL DEFAULT '',
    terminal      text NOT NULL DEFAULT '',
    error         text NOT NULL DEFAULT '',
    used_by       text NOT NULL DEFAULT '', -- "<module>:<id>" once a payment was recorded with it
    created_by    uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_intents_store_idx ON payment_intents (store_id, created_at DESC);

-- +goose Down
DROP TABLE payment_intents, einvoices, message_log, message_templates, voucher_ledger, vouchers, loyalty_ledger,
    business_settings;
ALTER TABLE shift_payments DROP CONSTRAINT shift_payments_kind_check;
ALTER TABLE shift_payments ADD CONSTRAINT shift_payments_kind_check
    CHECK (kind IN ('sale', 'refund', 'due', 'pay_in', 'pay_out'));
ALTER TABLE customers DROP COLUMN points, DROP COLUMN message_opt_in;
