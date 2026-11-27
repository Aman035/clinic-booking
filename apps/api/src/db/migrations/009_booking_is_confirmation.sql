-- A booking is the confirmation: there is no separate "confirm" step any more. Patients get a
-- confirmation message with a link to cancel or pick another time.
-- Postgres cannot drop a value from an enum without rebuilding the type, so 'confirmed' stays in
-- appointment_status but nothing writes it.
UPDATE appointments SET status = 'booked' WHERE status = 'confirmed';
ALTER TABLE appointments DROP COLUMN confirmed_at;
