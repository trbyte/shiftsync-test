CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE bookings (id UUID PRIMARY KEY, user_id INT NOT NULL, period tstzrange NOT NULL, EXCLUDE USING gist (period WITH &&));
