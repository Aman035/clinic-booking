import pino from 'pino';
import { loadConfig } from '../src/config.js';
import { createPool, type Db } from '../src/db/pool.js';
import type { Deps } from '../src/deps.js';
import { Background } from '../src/lib/background.js';
import { MemoryEventBus, type ClinicEvent } from '../src/lib/events.js';
import { hashPassword } from '../src/lib/passwords.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://clinic:clinic@localhost:5432/clinic_test';

export interface TestContext {
  deps: Deps;
  db: Db;
  events: ClinicEvent[];
  close(): Promise<void>;
}

export function createTestContext(poolSize = 20): TestContext {
  const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL, NODE_ENV: 'test', PUBLIC_WEB_URL: 'http://web.test' });
  const db = createPool(TEST_DATABASE_URL, poolSize);
  const bus = new MemoryEventBus();
  const events: ClinicEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const log = pino({ level: 'silent' });
  const deps: Deps = { config, db, bus, log, background: new Background(() => undefined) };
  return {
    deps,
    db,
    events,
    close: async () => {
      await deps.background.drain();
      await db.end();
    },
  };
}

export async function resetDb(db: Db, background?: Background): Promise<void> {
  await background?.drain();
  await db.query(
    `TRUNCATE staff_login_failures, waitlist_offers, waitlist_entries, doctor_leave, doctor_schedules, audit_log, staff_sessions, staff, messages, appointment_links, appointments, patients, slots, doctors, clinics RESTART IDENTITY CASCADE`,
  );
}

let n = 0;

/** Creates a clinic, a doctor and one slot. Returns their ids. */
export async function makeSlot(
  db: Db,
  opts: { capacity?: number; startsInMinutes?: number } = {},
): Promise<{ clinicId: string; doctorId: string; slotId: string }> {
  n++;
  const clinic = await db.query<{ id: string }>(
    `INSERT INTO clinics (slug, name, address) VALUES ($1, 'Test Clinic', '1 Test Road') RETURNING id`,
    [`test-${n}-${Date.now()}`],
  );
  const doctor = await db.query<{ id: string }>(
    `INSERT INTO doctors (clinic_id, name, specialty) VALUES ($1, 'Dr. Test', 'General') RETURNING id`,
    [clinic.rows[0]!.id],
  );
  const startsAt = new Date(Date.now() + (opts.startsInMinutes ?? 48 * 60) * 60_000);
  const slot = await db.query<{ id: string }>(
    `INSERT INTO slots (doctor_id, starts_at, ends_at, capacity) VALUES ($1, $2, $3, $4) RETURNING id`,
    [doctor.rows[0]!.id, startsAt, new Date(startsAt.getTime() + 15 * 60_000), opts.capacity ?? 1],
  );
  return { clinicId: clinic.rows[0]!.id, doctorId: doctor.rows[0]!.id, slotId: slot.rows[0]!.id };
}

export function phone(i: number): string {
  return `+919${String(100000000 + i).slice(-9)}`;
}

export async function slotState(db: Db, slotId: string): Promise<{ booked: number; live: number }> {
  const { rows } = await db.query(
    `SELECT s.booked_count AS booked,
            (SELECT count(*)::int FROM appointments a WHERE a.slot_id = s.id AND a.status <> 'cancelled') AS live
       FROM slots s WHERE s.id = $1`,
    [slotId],
  );
  return rows[0];
}

export const STAFF_PASSWORD = 'correct horse battery';

/** Creates a receptionist for a clinic. */
export async function makeStaff(db: Db, clinicId: string): Promise<{ staffId: string; clinicId: string; email: string }> {
  n++;
  const email = `staff${n}-${Date.now()}@test.example`;
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO staff (clinic_id, name, email, password_hash) VALUES ($1, $2, $3, $4) RETURNING id`,
    [clinicId, `Staff ${n}`, email, await hashPassword(STAFF_PASSWORD)],
  );
  return { staffId: rows[0]!.id, clinicId, email };
}
