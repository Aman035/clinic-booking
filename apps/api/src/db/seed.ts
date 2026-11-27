import { pathToFileURL } from 'node:url';
import { localDate, zonedTime } from '../lib/time.js';
import { hashPassword } from '../lib/passwords.js';
import { createPool, type Db } from './pool.js';

/**
 * Demo data: three clinics, a handful of doctors, and 15 minute slots for the next 7 days.
 * Idempotent, so it is safe to run on every start; it tops up slots as days roll forward.
 * The clinics are made up.
 */
const TZ = 'Asia/Kolkata';

const CLINICS = [
  { id: '7a1c0000-0000-4000-8000-000000000001', slug: 'indiranagar', name: 'Sunrise Family Clinic', address: '12th Main, Indiranagar, Bengaluru' },
  { id: '7a1c0000-0000-4000-8000-000000000002', slug: 'koramangala', name: 'Koramangala Health Centre', address: '80 Feet Road, Koramangala, Bengaluru' },
  { id: '7a1c0000-0000-4000-8000-000000000003', slug: 'whitefield', name: 'Whitefield Care Clinic', address: 'ITPL Main Road, Whitefield, Bengaluru' },
];

const DOCTORS = [
  { id: 'd0c00000-0000-4000-8000-000000000001', clinicId: CLINICS[0]!.id, name: 'Dr. Meera Rao', specialty: 'General Physician', capacity: 1 },
  // This doctor chose to overbook: two patients per morning slot.
  { id: 'd0c00000-0000-4000-8000-000000000002', clinicId: CLINICS[0]!.id, name: 'Dr. Arjun Shetty', specialty: 'Paediatrics', capacity: 2 },
  { id: 'd0c00000-0000-4000-8000-000000000003', clinicId: CLINICS[1]!.id, name: 'Dr. Kavya Nair', specialty: 'Dermatology', capacity: 1 },
  { id: 'd0c00000-0000-4000-8000-000000000004', clinicId: CLINICS[1]!.id, name: 'Dr. Rohan Iyer', specialty: 'General Physician', capacity: 1 },
  { id: 'd0c00000-0000-4000-8000-000000000005', clinicId: CLINICS[2]!.id, name: 'Dr. Sana Khan', specialty: 'ENT', capacity: 1 },
];

/**
 * One receptionist login per clinic: reception@<slug>.example. The password comes from
 * SEED_STAFF_PASSWORD (demo default below). These are demo accounts for made-up clinics.
 */
const DEMO_STAFF_PASSWORD = process.env.SEED_STAFF_PASSWORD ?? 'clinic-demo-123';

const SESSIONS = [
  { from: '09:00', to: '13:00', overbook: true },
  { from: '17:00', to: '20:00', overbook: false },
];
const SLOT_MINUTES = 15;
const DAYS = 7;

export async function seed(db: Db): Promise<void> {
  for (const c of CLINICS) {
    await db.query(
      `INSERT INTO clinics (id, slug, name, address, timezone) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO NOTHING`,
      [c.id, c.slug, c.name, c.address, TZ],
    );
  }
  for (const d of DOCTORS) {
    await db.query(
      `INSERT INTO doctors (id, clinic_id, name, specialty) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [d.id, d.clinicId, d.name, d.specialty],
    );
  }

  for (const c of CLINICS) {
    const email = `reception@${c.slug}.example`;
    const exists = await db.query('SELECT 1 FROM staff WHERE lower(email) = $1', [email]);
    if (exists.rowCount) continue;
    await db.query(
      `INSERT INTO staff (clinic_id, name, email, password_hash) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [c.id, `${c.name} reception`, email, await hashPassword(DEMO_STAFF_PASSWORD)],
    );
  }

  const doctorIds: string[] = [];
  const starts: Date[] = [];
  const ends: Date[] = [];
  const capacities: number[] = [];
  const today = new Date();

  for (let day = 0; day < DAYS; day++) {
    const date = localDate(new Date(today.getTime() + day * 86_400_000), TZ);
    for (const d of DOCTORS) {
      for (const s of SESSIONS) {
        let t = zonedTime(date, s.from, TZ);
        const end = zonedTime(date, s.to, TZ);
        while (t < end) {
          const next = new Date(t.getTime() + SLOT_MINUTES * 60_000);
          doctorIds.push(d.id);
          starts.push(t);
          ends.push(next);
          capacities.push(s.overbook ? d.capacity : 1);
          t = next;
        }
      }
    }
  }

  await db.query(
    `INSERT INTO slots (doctor_id, starts_at, ends_at, capacity)
     SELECT * FROM unnest($1::uuid[], $2::timestamptz[], $3::timestamptz[], $4::smallint[])
     ON CONFLICT (doctor_id, starts_at) DO NOTHING`,
    [doctorIds, starts, ends, capacities],
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { loadConfig } = await import('../config.js');
  const { migrate } = await import('./migrate.js');
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL, 2);
  await migrate(db);
  await seed(db);
  console.log('seeded');
  await db.end();
}
