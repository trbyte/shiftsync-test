CREATE TABLE orders (
    id SERIAL PRIMARY KEY,
    quantity INTEGER NOT NULL,
    total NUMERIC(10,2),
    paid BOOLEAN DEFAULT false,
    note TEXT
);
