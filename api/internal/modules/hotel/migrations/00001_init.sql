-- +goose Up
-- Hotel module: room types and rates, rooms and housekeeping, guests, reservations, folios, night audit.
-- Dates are hotel nights: a stay from arrival to departure covers the nights arrival … departure-1.

-- The database refuses two live reservations on one room for overlapping nights (exclusion constraint below).
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Per-property settings and reservation numbering (locked while booking: one booking at a time per property).
CREATE TABLE hotel_settings (
    store_id             uuid PRIMARY KEY REFERENCES stores (id) ON DELETE CASCADE,
    next_reservation_no  bigint NOT NULL DEFAULT 1,
    check_in_time        time NOT NULL DEFAULT '14:00',
    check_out_time       time NOT NULL DEFAULT '11:00'
);

-- Room types and their rates are business-wide (the same "Deluxe King" in every property).
CREATE TABLE hotel_room_types (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    code          text NOT NULL CHECK (code ~ '^[A-Z0-9]{1,10}$'),
    base_rate     bigint NOT NULL CHECK (base_rate >= 0),      -- per night
    max_adults    integer NOT NULL DEFAULT 2 CHECK (max_adults BETWEEN 1 AND 20),
    max_children  integer NOT NULL DEFAULT 0 CHECK (max_children BETWEEN 0 AND 20),
    tax_rate_bps  integer NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
    description   text NOT NULL DEFAULT '',
    active        boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, code),
    UNIQUE (id, business_id)
);

CREATE TABLE hotel_rooms (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id     uuid NOT NULL,
    store_id        uuid NOT NULL,
    room_type_id    uuid NOT NULL,
    number          text NOT NULL CHECK (length(number) BETWEEN 1 AND 20),
    floor           text NOT NULL DEFAULT '',
    housekeeping    text NOT NULL DEFAULT 'clean' CHECK (housekeeping IN ('clean', 'dirty', 'inspected')),
    out_of_service  boolean NOT NULL DEFAULT false,
    notes           text NOT NULL DEFAULT '',
    active          boolean NOT NULL DEFAULT true,          -- false = removed (kept for old stays)
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, store_id),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (room_type_id, business_id) REFERENCES hotel_room_types (id, business_id)
);
CREATE UNIQUE INDEX hotel_rooms_number_key ON hotel_rooms (store_id, lower(number)) WHERE active;
CREATE INDEX hotel_rooms_type_idx ON hotel_rooms (store_id, room_type_id) WHERE active;

-- Guests are business-wide: a returning guest is found at any property.
CREATE TABLE hotel_guests (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    phone        text NOT NULL DEFAULT '',
    email        text NOT NULL DEFAULT '',
    id_type      text NOT NULL DEFAULT '',     -- passport, national ID…
    id_number    text NOT NULL DEFAULT '',
    address      text NOT NULL DEFAULT '',
    notes        text NOT NULL DEFAULT '',
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, business_id)
);
CREATE INDEX hotel_guests_name_idx ON hotel_guests (business_id, lower(name));
CREATE INDEX hotel_guests_phone_idx ON hotel_guests (business_id, phone);

CREATE TABLE hotel_reservations (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id     uuid NOT NULL,
    store_id        uuid NOT NULL,
    number          bigint NOT NULL,
    guest_id        uuid NOT NULL,
    room_type_id    uuid NOT NULL,
    room_id         uuid,
    arrival         date NOT NULL,
    departure       date NOT NULL,
    adults          integer NOT NULL CHECK (adults BETWEEN 1 AND 20),
    children        integer NOT NULL DEFAULT 0 CHECK (children BETWEEN 0 AND 20),
    rate            bigint NOT NULL CHECK (rate >= 0),       -- per night, as agreed
    tax_rate_bps    integer NOT NULL,
    status          text NOT NULL DEFAULT 'confirmed'
                    CHECK (status IN ('confirmed', 'checked_in', 'checked_out', 'cancelled', 'no_show')),
    source          text NOT NULL DEFAULT 'walk_in' CHECK (source IN ('walk_in', 'phone', 'email', 'website', 'ota', 'other')),
    notes           text NOT NULL DEFAULT '',
    created_by      uuid NOT NULL REFERENCES users (id),
    checked_in_at   timestamptz,
    checked_out_at  timestamptz,
    cancelled_at    timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CHECK (departure > arrival),
    UNIQUE (store_id, number),
    FOREIGN KEY (store_id, business_id) REFERENCES stores (id, business_id) ON DELETE CASCADE,
    FOREIGN KEY (guest_id, business_id) REFERENCES hotel_guests (id, business_id),
    FOREIGN KEY (room_type_id, business_id) REFERENCES hotel_room_types (id, business_id),
    FOREIGN KEY (room_id, store_id) REFERENCES hotel_rooms (id, store_id),
    CONSTRAINT hotel_reservations_no_double_booking EXCLUDE USING gist
        (room_id WITH =, daterange(arrival, departure) WITH &&)
        WHERE (room_id IS NOT NULL AND status IN ('confirmed', 'checked_in'))
);
CREATE INDEX hotel_reservations_dates_idx ON hotel_reservations (store_id, arrival, departure);
CREATE INDEX hotel_reservations_status_idx ON hotel_reservations (store_id, status);
CREATE INDEX hotel_reservations_guest_idx ON hotel_reservations (guest_id);

-- The guest's bill. All amounts are positive: charges (room nights, extras; incl. tax) add to the balance,
-- payments take it down, refunds (money back to an overpaid guest) put it back up.
CREATE TABLE hotel_folio_entries (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reservation_id  uuid NOT NULL REFERENCES hotel_reservations (id) ON DELETE CASCADE,
    kind            text NOT NULL CHECK (kind IN ('room', 'charge', 'payment', 'refund')),
    description     text NOT NULL,
    night           date,                          -- room charges: the night charged
    amount          bigint NOT NULL CHECK (amount > 0),
    tax             bigint NOT NULL DEFAULT 0,
    method          text CHECK (method IN ('cash', 'card', 'upi', 'other')),
    reference       text NOT NULL DEFAULT '',
    posted_by       uuid NOT NULL REFERENCES users (id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    CHECK ((kind = 'room') = (night IS NOT NULL)),
    CHECK ((kind IN ('payment', 'refund')) = (method IS NOT NULL))
);
CREATE UNIQUE INDEX hotel_folio_room_night_key ON hotel_folio_entries (reservation_id, night) WHERE kind = 'room';
CREATE INDEX hotel_folio_reservation_idx ON hotel_folio_entries (reservation_id, created_at);
CREATE INDEX hotel_folio_night_idx ON hotel_folio_entries (night) WHERE kind = 'room';

-- +goose Down
DROP TABLE hotel_folio_entries, hotel_reservations, hotel_guests, hotel_rooms, hotel_room_types, hotel_settings;
