-- Core schema. Times are stored as timestamptz (UTC) and rendered in the clinic's timezone.

CREATE TABLE clinics (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  address     text NOT NULL,
  timezone    text NOT NULL DEFAULT 'Asia/Kolkata',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE doctors (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id             uuid NOT NULL REFERENCES clinics(id),
  name                  text NOT NULL,
  specialty             text NOT NULL,
  -- Set by the receptionist when the doctor is behind. Shown to patients on their link.
  running_late_minutes  integer NOT NULL DEFAULT 0 CHECK (running_late_minutes BETWEEN 0 AND 240),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX doctors_clinic_idx ON doctors (clinic_id);

-- A slot is a bookable time window. capacity > 1 means the doctor chose to overbook it.
-- booked_count is maintained in the same transaction as the appointment rows, and the CHECK
-- makes overbooking impossible even if application code gets it wrong.
CREATE TABLE slots (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id     uuid NOT NULL REFERENCES doctors(id),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  capacity      smallint NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 10),
  booked_count  smallint NOT NULL DEFAULT 0,
  CONSTRAINT slots_within_capacity CHECK (booked_count >= 0 AND booked_count <= capacity),
  CONSTRAINT slots_valid_window CHECK (ends_at > starts_at),
  CONSTRAINT slots_doctor_start_unique UNIQUE (doctor_id, starts_at)
);

CREATE TABLE patients (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       text NOT NULL UNIQUE, -- E.164, e.g. +919812345678
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE appointment_status AS ENUM (
  'booked', 'confirmed', 'checked_in', 'completed', 'no_show', 'cancelled'
);

CREATE TABLE appointments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slot_id          uuid NOT NULL REFERENCES slots(id),
  doctor_id        uuid NOT NULL REFERENCES doctors(id),
  clinic_id        uuid NOT NULL REFERENCES clinics(id),
  patient_id       uuid NOT NULL REFERENCES patients(id),
  status           appointment_status NOT NULL DEFAULT 'booked',
  source           text NOT NULL CHECK (source IN ('online', 'phone')),
  -- Visible to clinic staff only. Never included in patient links or messages.
  visit_reason     text,
  idempotency_key  text UNIQUE,
  cancelled_by     text CHECK (cancelled_by IN ('patient', 'clinic')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  confirmed_at     timestamptz,
  cancelled_at     timestamptz,
  checked_in_at    timestamptz
);
-- The same patient cannot hold two live seats in one slot.
CREATE UNIQUE INDEX appointments_one_live_per_patient_slot
  ON appointments (slot_id, patient_id) WHERE status <> 'cancelled';
CREATE INDEX appointments_slot_idx ON appointments (slot_id);
CREATE INDEX appointments_clinic_created_idx ON appointments (clinic_id, created_at);

-- Patient links. Only a SHA-256 of the token is stored, so a database leak does not leak links.
-- The raw token is derived from id with an HMAC, so the server can rebuild it (for idempotent
-- replays and reminder messages) without ever persisting it.
CREATE TABLE appointment_links (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id  uuid NOT NULL UNIQUE REFERENCES appointments(id),
  token_hash      bytea NOT NULL UNIQUE,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- Outbound messages. Postgres doubles as the queue: workers claim rows with SKIP LOCKED.
CREATE TABLE messages (
  id              bigserial PRIMARY KEY,
  appointment_id  uuid NOT NULL REFERENCES appointments(id),
  kind            text NOT NULL CHECK (kind IN ('booking_confirmation', 'reminder')),
  channel         text NOT NULL CHECK (channel IN ('whatsapp', 'sms')),
  send_at         timestamptz NOT NULL,
  status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  attempts        integer NOT NULL DEFAULT 0,
  locked_at       timestamptz,
  sent_at         timestamptz,
  cost_paise      integer,
  last_error      text,
  CONSTRAINT messages_one_per_kind UNIQUE (appointment_id, kind)
);
CREATE INDEX messages_due_idx ON messages (send_at) WHERE status = 'pending';
