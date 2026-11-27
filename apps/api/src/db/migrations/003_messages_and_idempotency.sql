-- Patients booked by the clinic must hear about it when the clinic cancels.
ALTER TABLE messages DROP CONSTRAINT messages_kind_check;
ALTER TABLE messages ADD CONSTRAINT messages_kind_check
  CHECK (kind IN ('booking_confirmation', 'reminder', 'cancellation'));

-- Fingerprint of the original booking request (slot + phone). A retry with the same
-- Idempotency-Key but different details is rejected instead of replaying someone else's booking.
ALTER TABLE appointments ADD COLUMN request_hash bytea;
