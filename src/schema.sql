CREATE TABLE IF NOT EXISTS users (
 telegram_id bigint PRIMARY KEY, name text NOT NULL, username text, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS workers (
 telegram_id bigint PRIMARY KEY, name text NOT NULL, role text NOT NULL CHECK(role IN ('instructor','rental')),
 active boolean NOT NULL DEFAULT true, ski boolean NOT NULL DEFAULT true, snowboard boolean NOT NULL DEFAULT true,
 commission_type text NOT NULL CHECK(commission_type IN ('fixed','percent')), commission_value integer NOT NULL CHECK(commission_value>=0 AND (commission_type='fixed' OR commission_value<=100)),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS services (
 id text PRIMARY KEY, name text NOT NULL, role text NOT NULL CHECK(role IN ('instructor','rental')),
 unit_price integer NOT NULL CHECK(unit_price>0), active boolean NOT NULL DEFAULT true
);
INSERT INTO services(id,name,role,unit_price) VALUES
 ('ski','Инструктор по лыжам','instructor',3000),('snowboard','Инструктор по сноуборду','instructor',3000),
 ('rent_ski','Прокат лыж','rental',1500),('rent_snowboard','Прокат сноуборда','rental',1500) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS bookings (
 id bigserial PRIMARY KEY, customer_id bigint NOT NULL REFERENCES users(telegram_id),
 service_id text NOT NULL REFERENCES services(id), service_name text NOT NULL, role text NOT NULL,
 starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL CHECK(ends_at>starts_at),
 quantity integer NOT NULL CHECK(quantity>0), duration integer NOT NULL CHECK(duration>0), details text NOT NULL,
 amount integer NOT NULL CHECK(amount>0), status text NOT NULL CHECK(status IN ('open','awaiting_payment','payment_review','confirmed','completed','cancelled','expired','refund_review','refunded')),
 worker_id bigint REFERENCES workers(telegram_id), worker_name text, commission_amount integer CHECK(commission_amount>=0), payout_amount integer CHECK(payout_amount>=0),
 paid_out_at timestamptz, deadline timestamptz, group_id bigint NOT NULL, group_message_id bigint,
 request_key text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bookings_worker_time ON bookings(worker_id,starts_at,ends_at);
CREATE INDEX IF NOT EXISTS bookings_customer ON bookings(customer_id,created_at DESC);
CREATE INDEX IF NOT EXISTS bookings_status_deadline ON bookings(status,deadline);
CREATE TABLE IF NOT EXISTS payments (
 booking_id bigint PRIMARY KEY REFERENCES bookings(id), provider text NOT NULL DEFAULT 'manual_qr', external_id text,
 amount integer NOT NULL CHECK(amount>0), status text NOT NULL CHECK(status IN ('pending','reported','verified','refund_review','refunded','closed')),
 proof_file_id text, reported_at timestamptz, verified_at timestamptz, refunded_at timestamptz
);
CREATE TABLE IF NOT EXISTS audit_log (
 id bigserial PRIMARY KEY, booking_id bigint REFERENCES bookings(id), actor text NOT NULL, action text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS outbox (
 id bigserial PRIMARY KEY, booking_id bigint NOT NULL REFERENCES bookings(id), kind text NOT NULL,
 attempts integer NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz, last_error text
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(available_at,id) WHERE sent_at IS NULL;
-- v0.2: additive migration; preserves existing orders and payments.
ALTER TABLE workers ADD COLUMN IF NOT EXISTS username text;
ALTER TABLE workers ADD COLUMN IF NOT EXISTS registration_status text NOT NULL DEFAULT 'approved';
ALTER TABLE workers ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE workers ADD COLUMN IF NOT EXISTS ski_price integer CHECK(ski_price>0);
ALTER TABLE workers ADD COLUMN IF NOT EXISTS snowboard_price integer CHECK(snowboard_price>0);
ALTER TABLE workers ADD COLUMN IF NOT EXISTS ski_child_price integer CHECK(ski_child_price>0);
ALTER TABLE workers ADD COLUMN IF NOT EXISTS snowboard_child_price integer CHECK(snowboard_child_price>0);
ALTER TABLE services ADD COLUMN IF NOT EXISTS child_price integer CHECK(child_price>0);
UPDATE services SET child_price=unit_price WHERE child_price IS NULL;
UPDATE services SET active=false WHERE role='rental';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS child_rate boolean NOT NULL DEFAULT false;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE TABLE IF NOT EXISTS instructor_registration (telegram_id bigint PRIMARY KEY, stage text NOT NULL, name text, updated_at timestamptz NOT NULL DEFAULT now());

-- v0.3: durable QR and channel publication history. No existing data removed.
CREATE TABLE IF NOT EXISTS payment_qr (
 id smallint PRIMARY KEY CHECK(id=1), image bytea NOT NULL CHECK(octet_length(image)<=4194304),
 mime text NOT NULL CHECK(mime IN ('image/png','image/jpeg')), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS channel_posts (
 id bigserial PRIMARY KEY, chat_id text NOT NULL, body text NOT NULL,
 media_type text NOT NULL CHECK(media_type IN ('text','photo','video')), media bytea,
 with_button boolean NOT NULL DEFAULT true, button_text text NOT NULL, button_url text NOT NULL,
 pin_requested boolean NOT NULL DEFAULT false, pinned boolean NOT NULL DEFAULT false,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sending','published','failed','uncertain','cancelled','deleted')),
 scheduled_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, published_at timestamptz,
 telegram_chat_id text, telegram_message_id bigint, last_error text, pin_error text,
 request_key text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS channel_posts_due ON channel_posts(scheduled_at,id) WHERE status='queued';

-- v0.4: manual payment details persist in Neon; no existing data is removed.
CREATE TABLE IF NOT EXISTS manual_payment_settings (
 id smallint PRIMARY KEY CHECK(id=1), phone text NOT NULL DEFAULT '', bank text NOT NULL DEFAULT '',
 recipient text NOT NULL DEFAULT '', instruction text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now()
);

-- v0.5.0: existing bookings and manual transfers keep their original provider.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_mode text NOT NULL DEFAULT 'manual'
 CHECK (payment_mode IN ('manual','test','live'));
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS refunded_minor bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid_out_minor bigint CHECK (paid_out_minor >= 0);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_review_reason text;

CREATE TABLE IF NOT EXISTS yookassa_settings (
 id smallint PRIMARY KEY CHECK(id=1), mode text NOT NULL CHECK(mode IN ('manual','test','live'))
);
INSERT INTO yookassa_settings(id,mode) VALUES(1,'manual') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS yookassa_payments (
 id uuid PRIMARY KEY, booking_id bigint REFERENCES bookings(id),
 mode text NOT NULL CHECK(mode IN ('test','live')), shop_id text NOT NULL,
 amount_minor bigint NOT NULL CHECK(amount_minor >= 100), currency text NOT NULL DEFAULT 'RUB' CHECK(currency='RUB'),
 status text NOT NULL DEFAULT 'creating' CHECK(status IN ('creating','pending','waiting_for_capture','succeeded','canceled')),
 external_id uuid UNIQUE, checkout_url text, return_url text NOT NULL,
 refundable boolean NOT NULL DEFAULT false, review_reason text, last_error text,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 confirmed_at timestamptz, next_check timestamptz NOT NULL DEFAULT now(),
 CHECK (mode='test' OR booking_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS yookassa_one_open_payment ON yookassa_payments(booking_id)
 WHERE booking_id IS NOT NULL AND status <> 'canceled';
CREATE INDEX IF NOT EXISTS yookassa_payment_history ON yookassa_payments(booking_id,created_at DESC);
CREATE INDEX IF NOT EXISTS yookassa_payment_recent ON yookassa_payments(created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS yookassa_payment_check ON yookassa_payments(next_check)
 WHERE status IN ('creating','pending','waiting_for_capture');

CREATE TABLE IF NOT EXISTS yookassa_refunds (
 id uuid PRIMARY KEY, payment_id uuid NOT NULL REFERENCES yookassa_payments(id),
 external_id uuid UNIQUE, amount_minor bigint NOT NULL CHECK(amount_minor >= 100),
 currency text NOT NULL DEFAULT 'RUB' CHECK(currency='RUB'), reason text NOT NULL,
 status text NOT NULL DEFAULT 'creating' CHECK(status IN ('creating','pending','succeeded','canceled')),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 confirmed_at timestamptz, last_error text, next_check timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS yookassa_refund_payment ON yookassa_refunds(payment_id);
CREATE INDEX IF NOT EXISTS yookassa_refund_check ON yookassa_refunds(next_check) WHERE status IN ('creating','pending');

CREATE TABLE IF NOT EXISTS yookassa_events (
 id bigserial PRIMARY KEY, payment_id uuid NOT NULL REFERENCES yookassa_payments(id),
 object_id uuid NOT NULL, kind text NOT NULL, detail text, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(payment_id,object_id,kind)
);
CREATE INDEX IF NOT EXISTS yookassa_events_payment ON yookassa_events(payment_id,id DESC);
CREATE TABLE IF NOT EXISTS yookassa_delivery (
 event_id bigint NOT NULL REFERENCES yookassa_events(id), chat_id text NOT NULL, text text NOT NULL, link text, link_label text,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','failed','uncertain')),
 attempts integer NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now(),
 next_attempt timestamptz NOT NULL DEFAULT now(), last_error text, PRIMARY KEY(event_id,chat_id)
);
CREATE INDEX IF NOT EXISTS yookassa_delivery_due ON yookassa_delivery(next_attempt) WHERE status='pending';

CREATE OR REPLACE VIEW booking_finance AS
 SELECT b.id, b.worker_id, b.status, b.payment_mode, b.paid_out_at, b.refunded_minor,
        net AS net_minor, commission AS commission_minor, net - commission AS payout_minor,
        COALESCE(b.paid_out_minor, CASE WHEN b.paid_out_at IS NOT NULL THEN b.payout_amount::bigint * 100 END, 0) AS paid_minor
 FROM bookings b
 CROSS JOIN LATERAL (SELECT GREATEST(0, b.amount::bigint * 100 - b.refunded_minor) AS net) n
 CROSS JOIN LATERAL (SELECT round(n.net::numeric * COALESCE(b.commission_amount,0) / b.amount)::bigint AS commission) c;
