-- pg_dump-ish schema
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TYPE mood AS ENUM ('happy', 'sad');
CREATE SCHEMA IF NOT EXISTS app;
/* block comment */
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  email CITEXT UNIQUE NOT NULL,
  tags TEXT[] DEFAULT '{}',
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  feeling mood,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  age INT CHECK (age >= 0),
  CONSTRAINT email_lower CHECK (email = lower(email))
);
CREATE OR REPLACE FUNCTION set_updated() RETURNS trigger AS $$
BEGIN
  NEW.created_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated();
CREATE TABLE orders (
  id SERIAL,
  user_id BIGINT NOT NULL,
  total NUMERIC(10,2) NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX idx_orders_user ON orders(user_id);
CREATE VIEW order_totals AS SELECT user_id, SUM(total) AS total FROM orders GROUP BY user_id;
CREATE TABLE app.settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE "user" ("id" SERIAL PRIMARY KEY, "order" INT);
