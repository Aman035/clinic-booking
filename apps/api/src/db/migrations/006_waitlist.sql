-- Patients waiting for a doctor on a given day when nothing is free.
CREATE TABLE waitlist_entries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id   uuid NOT NULL REFERENCES doctors(id),
  clinic_id   uuid NOT NULL REFERENCES clinics(id),
  day         date NOT NULL, -- clinic-local date
  patient_id  uuid NOT NULL REFERENCES patients(id),
  status      text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'booked')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX waitlist_one_per_patient_day
  ON waitlist_entries (doctor_id, day, patient_id) WHERE status = 'waiting';
CREATE INDEX waitlist_queue_idx ON waitlist_entries (doctor_id, day, created_at) WHERE status = 'waiting';

-- An offer of a freed seat. Not a hold: several waiters may get an offer for the same seat, and
-- the normal booking guarantee decides who gets it.
CREATE TABLE waitlist_offers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id    uuid NOT NULL REFERENCES waitlist_entries(id),
  slot_id     uuid NOT NULL REFERENCES slots(id),
  token_hash  bytea NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  claimed_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waitlist_offer_once UNIQUE (entry_id, slot_id)
);

-- Offer messages have no appointment yet.
ALTER TABLE messages ALTER COLUMN appointment_id DROP NOT NULL;
ALTER TABLE messages ADD COLUMN waitlist_offer_id uuid REFERENCES waitlist_offers(id);
ALTER TABLE messages ADD CONSTRAINT messages_one_subject
  CHECK ((appointment_id IS NULL) <> (waitlist_offer_id IS NULL));
ALTER TABLE messages DROP CONSTRAINT messages_kind_check;
ALTER TABLE messages ADD CONSTRAINT messages_kind_check
  CHECK (kind IN ('booking_confirmation', 'reminder', 'cancellation', 'waitlist_offer'));
