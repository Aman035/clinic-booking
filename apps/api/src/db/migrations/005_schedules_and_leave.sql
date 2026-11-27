-- Weekly working hours per doctor. Slots are generated from these rules, a couple of weeks ahead.
CREATE TABLE doctor_schedules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id     uuid NOT NULL REFERENCES doctors(id),
  weekday       smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7), -- ISO: Monday = 1
  start_time    time NOT NULL,
  end_time      time NOT NULL,
  slot_minutes  smallint NOT NULL CHECK (slot_minutes BETWEEN 5 AND 120),
  -- The doctor's overbooking choice for this block of time.
  capacity      smallint NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 10),
  CONSTRAINT doctor_schedules_window CHECK (end_time > start_time)
);
CREATE INDEX doctor_schedules_doctor_idx ON doctor_schedules (doctor_id);

-- Days a doctor is away. Known leave closes slots before patients can book them, which is the
-- main lever on clinic-initiated cancellations.
CREATE TABLE doctor_leave (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id   uuid NOT NULL REFERENCES doctors(id),
  starts_on   date NOT NULL,
  ends_on     date NOT NULL,
  created_by  uuid REFERENCES staff(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT doctor_leave_range CHECK (ends_on >= starts_on)
);
CREATE INDEX doctor_leave_doctor_idx ON doctor_leave (doctor_id, starts_on);

-- A closed slot is never offered or booked. It is kept (not deleted) because cancelled
-- appointments still point at it.
ALTER TABLE slots
  ADD COLUMN closed_at timestamptz,
  ADD COLUMN closed_reason text CHECK (closed_reason IN ('leave', 'schedule'));
