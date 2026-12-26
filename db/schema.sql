-- Safe to run on every boot: everything is IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,   -- a customer's saved location, optional
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- restaurants.id and riders.id are the same id as users.id
CREATE TABLE IF NOT EXISTS restaurants (
  id           uuid PRIMARY KEY REFERENCES users(id),
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  prep_minutes int NOT NULL DEFAULT 15
);

CREATE TABLE IF NOT EXISTS riders (
  id       uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL CHECK (capacity > 0),
  -- pending offers + orders being carried. The CHECK makes overload impossible.
  load     int NOT NULL DEFAULT 0,
  CONSTRAINT load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id               uuid PRIMARY KEY,
  customer_id      uuid NOT NULL REFERENCES users(id),
  restaurant_id    uuid NOT NULL REFERENCES restaurants(id),
  rider_id         uuid REFERENCES riders(id),
  status           text NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'pending'
                   CHECK (payment_status IN ('pending','paid','refund_due')),
  total            numeric(12,2) NOT NULL CHECK (total > 0),
  items            jsonb NOT NULL DEFAULT '[]',
  dropoff_lat      double precision,
  dropoff_lng      double precision,
  dropoff_address  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  paid_at          timestamptz,
  accepted_at      timestamptz,
  ready_at         timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  cancelled_at     timestamptz,
  -- When the dispatcher may next look at this order. 'infinity' = an offer is open.
  next_dispatch_at timestamptz NOT NULL DEFAULT 'infinity',
  dispatch_round   int NOT NULL DEFAULT 0,
  dispatch_note    text CHECK (dispatch_note IN ('NO_RIDER','ALL_TRIED')),
  CONSTRAINT moving_needs_rider CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
-- Added later, so it also reaches databases that already exist. Two orders on one route share it.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS batch_id uuid;
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at, id) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_by_customer ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_by_rider ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_active ON orders (created_at) WHERE status NOT IN ('DELIVERED','CANCELLED');

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id  uuid NOT NULL REFERENCES users(id),
  key          text NOT NULL,
  request_hash text NOT NULL,
  response     jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','accepted','declined','expired','cancelled')),
  round        int NOT NULL,
  distance_m   int NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer_per_order  ON offers (order_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer_per_order ON offers (order_id) WHERE status = 'accepted';
CREATE INDEX IF NOT EXISTS offers_pending_by_rider  ON offers (rider_id)   WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS offers_pending_by_expiry ON offers (expires_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS offers_by_order ON offers (order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  type       text NOT NULL,
  actor_role text NOT NULL,
  actor_id   uuid,
  data       jsonb NOT NULL DEFAULT '{}',
  at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS order_events_by_order ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,   -- the provider's event id: one id is processed once
  order_id    uuid NOT NULL REFERENCES orders(id),
  amount      numeric(12,2) NOT NULL,
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
