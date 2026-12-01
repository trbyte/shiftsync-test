CREATE TABLE users (
    id UUID PRIMARY KEY
);

CREATE TABLE orders (
    id UUID PRIMARY KEY,
    user_id UUID,
    total NUMERIC
);
