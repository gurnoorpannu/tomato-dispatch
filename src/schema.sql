-- Postgres is the source of truth for who owns an order.
-- Safe to run on every boot.

CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,          -- customer home address
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id           text PRIMARY KEY REFERENCES users(id),
  name         text NOT NULL,
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  prep_minutes int NOT NULL DEFAULT 15 CHECK (prep_minutes BETWEEN 0 AND 180),
  menu         jsonb NOT NULL DEFAULT '[]',
  open_menu    boolean NOT NULL DEFAULT false   -- eval restaurants accept items that are not on the menu
);

CREATE TABLE IF NOT EXISTS riders (
  id       text PRIMARY KEY REFERENCES users(id),
  name     text NOT NULL,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  load     int NOT NULL DEFAULT 0,        -- live offers + orders in hand
  CONSTRAINT rider_never_over_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              text PRIMARY KEY,
  customer_id     text NOT NULL REFERENCES users(id),
  restaurant_id   text NOT NULL REFERENCES restaurants(id),
  rider_id        text REFERENCES riders(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PENDING','PAID','REFUND_PENDING')),
  items           jsonb NOT NULL,
  total           numeric(12,2) NOT NULL CHECK (total > 0),
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  drop_address    text,
  prep_minutes    int NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  cancel_reason   text,
  promised_at     timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  paid_at         timestamptz,
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  CONSTRAINT one_order_per_key UNIQUE (customer_id, idempotency_key),
  CONSTRAINT accepted_means_paid CHECK (status IN ('PLACED','CANCELLED') OR payment_status = 'PAID'),
  CONSTRAINT moving_means_assigned CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_silent_since timestamptz; -- assigned rider went offline before pickup
CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_in_hand ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');

CREATE TABLE IF NOT EXISTS offers (
  id           text PRIMARY KEY,
  order_id     text NOT NULL REFERENCES orders(id),
  rider_id     text NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','DECLINED','EXPIRED','CANCELLED')),
  distance_m   int NOT NULL,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- The two guarantees behind "never two riders for one order".
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_winner_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_by_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_expiring ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_by_order ON offers (order_id);

-- Everything that happened to an order: feeds the timeline, support and delay analysis.
CREATE TABLE IF NOT EXISTS order_events (
  id         bigserial PRIMARY KEY,
  order_id   text NOT NULL REFERENCES orders(id),
  type       text NOT NULL,
  actor_id   text,
  actor_role text,
  data       jsonb NOT NULL DEFAULT '{}',
  at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id, id);

-- Why the dispatcher chose (or could not choose) a rider.
CREATE TABLE IF NOT EXISTS dispatch_decisions (
  id         bigserial PRIMARY KEY,
  order_id   text NOT NULL REFERENCES orders(id),
  outcome    text NOT NULL,
  rider_id   text,
  radius_m   int NOT NULL,
  surge      boolean NOT NULL,
  candidates jsonb NOT NULL,
  at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS dispatch_decisions_order ON dispatch_decisions (order_id, id);

CREATE TABLE IF NOT EXISTS payment_events (
  id           text PRIMARY KEY,           -- provider event id: a replay hits this key
  type         text NOT NULL,
  order_id     text,
  amount       numeric(12,2),
  payload_hash text NOT NULL,
  outcome      text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);
