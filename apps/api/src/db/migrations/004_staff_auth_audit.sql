-- Clinic staff. Each account belongs to exactly one clinic and only ever sees that clinic.
CREATE TABLE staff (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id      uuid NOT NULL REFERENCES clinics(id),
  name           text NOT NULL,
  email          text NOT NULL,
  password_hash  text NOT NULL, -- scrypt, see lib/passwords.ts
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX staff_email_unique ON staff (lower(email));

-- Opaque bearer sessions. Only a SHA-256 of the token is stored.
CREATE TABLE staff_sessions (
  token_hash  bytea PRIMARY KEY,
  staff_id    uuid NOT NULL REFERENCES staff(id),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_sessions_staff_idx ON staff_sessions (staff_id);

-- Who changed what. Written in the same transaction as the change itself.
CREATE TABLE audit_log (
  id              bigserial PRIMARY KEY,
  clinic_id       uuid NOT NULL REFERENCES clinics(id),
  actor           text NOT NULL CHECK (actor IN ('staff', 'patient')),
  staff_id        uuid REFERENCES staff(id),
  action          text NOT NULL,
  appointment_id  uuid REFERENCES appointments(id),
  detail          jsonb NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_staff_has_id CHECK (actor <> 'staff' OR staff_id IS NOT NULL)
);
CREATE INDEX audit_log_clinic_time_idx ON audit_log (clinic_id, created_at DESC);
CREATE INDEX audit_log_appointment_idx ON audit_log (appointment_id);
