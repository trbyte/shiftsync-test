CREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, total NUMERIC NOT NULL);
CREATE VIEW order_totals AS SELECT user_id, SUM(total) AS total FROM orders GROUP BY user_id;
CREATE MATERIALIZED VIEW big_orders AS SELECT o.* FROM orders o WHERE total > 100;
