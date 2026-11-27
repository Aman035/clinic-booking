-- "Called in" closes the loop on wait time: check-in -> called in -> done, each timestamped.
ALTER TYPE appointment_status ADD VALUE IF NOT EXISTS 'in_consultation' BEFORE 'completed';
ALTER TABLE appointments
  ADD COLUMN called_in_at timestamptz,
  ADD COLUMN completed_at timestamptz;
