-- Demo data. All demo users have the password:  password123
-- IMPORTANT: coordinates are placeholders. Replace them with points near your college
-- (longitude first, then latitude) so distance and delivery-fee tests look realistic.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

INSERT INTO users (name, email, phone, password_hash, role) VALUES
  ('Demo Admin',    'admin@demo.com',     '9000000001', crypt('password123', gen_salt('bf')), 'admin'),
  ('Demo Owner',    'owner@demo.com',     '9000000002', crypt('password123', gen_salt('bf')), 'pump_owner'),
  ('Driver One',    'driver1@demo.com',   '9000000003', crypt('password123', gen_salt('bf')), 'driver'),
  ('Driver Two',    'driver2@demo.com',   '9000000004', crypt('password123', gen_salt('bf')), 'driver'),
  ('Demo Customer', 'customer@demo.com',  '9000000005', crypt('password123', gen_salt('bf')), 'customer');

INSERT INTO drivers (user_id, is_available, current_location)
SELECT id, true, ST_SetSRID(ST_MakePoint(77.5950, 12.9720), 4326)::geography
FROM users WHERE email = 'driver1@demo.com';

INSERT INTO drivers (user_id, is_available, current_location)
SELECT id, true, ST_SetSRID(ST_MakePoint(77.6100, 12.9800), 4326)::geography
FROM users WHERE email = 'driver2@demo.com';

INSERT INTO pumps (owner_id, name, address, location)
SELECT id, 'City Fuel Station', 'Main Road', ST_SetSRID(ST_MakePoint(77.5900, 12.9700), 4326)::geography
FROM users WHERE email = 'owner@demo.com';

INSERT INTO pumps (owner_id, name, address, location)
SELECT id, 'Highway Petrol Pump', 'Ring Road', ST_SetSRID(ST_MakePoint(77.6200, 12.9900), 4326)::geography
FROM users WHERE email = 'owner@demo.com';

INSERT INTO fuel_inventory (pump_id, fuel_type, price_per_litre, stock_litres)
SELECT id, 'petrol', 105.00, 500 FROM pumps;
INSERT INTO fuel_inventory (pump_id, fuel_type, price_per_litre, stock_litres)
SELECT id, 'diesel',  93.00, 400 FROM pumps;
