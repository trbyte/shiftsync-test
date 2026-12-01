CREATE TYPE order_status AS ENUM ('new', 'paid');
CREATE TABLE IF NOT EXISTS public.users (
  id BIGSERIAL PRIMARY KEY,
  "Email" TEXT UNIQUE,
  first_name VARCHAR(50) NOT NULL,
  last_name VARCHAR(50) NOT NULL,
  full_name TEXT GENERATED ALWAYS AS (first_name || ' ' || last_name) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_names CHECK (char_length(first_name) > 0)
);
CREATE TABLE orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status order_status NOT NULL DEFAULT 'new',
  total NUMERIC(10,2) NOT NULL CHECK (total >= 0),
  tags TEXT[] NOT NULL DEFAULT '{}'
);
ALTER TABLE ONLY public.orders ADD CONSTRAINT orders_total_ck CHECK (total < 100000);
ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT;
ALTER TABLE users ALTER COLUMN bio TYPE VARCHAR(500);
ALTER TABLE orders RENAME TO purchases;
CREATE INDEX IF NOT EXISTS idx_p_user ON purchases(user_id);
CREATE UNIQUE INDEX CONCURRENTLY idx_u_email ON users (lower("Email"));
COMMENT ON TABLE users IS 'app users';
CREATE TABLE bookings (id UUID PRIMARY KEY, user_id BIGINT NOT NULL, period tstzrange NOT NULL, EXCLUDE USING gist (period WITH &&));
CREATE TABLE events (id SERIAL, at DATE NOT NULL) PARTITION BY RANGE (at);
CREATE TABLE events_2024 PARTITION OF events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
