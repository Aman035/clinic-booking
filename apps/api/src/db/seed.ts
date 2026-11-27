import { pathToFileURL } from 'node:url';
import { hashPassword } from '../lib/passwords.js';
import { generateAllSlots } from '../modules/schedule/schedule.service.js';
import { createPool, type Db } from './pool.js';

/**
 * Demo data: three clinics, a handful of doctors with weekly hours, and one receptionist login
 * per clinic. Slots are generated from the hours by the schedule module. Idempotent, so it is safe
 * to run on every start.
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

/** Working hours for every seeded doctor, Monday to Saturday. Sundays off. */
const WEEKLY_HOURS = [
  { startTime: '09:00', endTime: '13:00', overbook: true },
  { startTime: '17:00', endTime: '20:00', overbook: false },
];
const SLOT_MINUTES = 15;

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

  for (const d of DOCTORS) {
    const has = await db.query('SELECT 1 FROM doctor_schedules WHERE doctor_id = $1 LIMIT 1', [d.id]);
    if (has.rowCount) continue;
    for (let weekday = 1; weekday <= 6; weekday++) {
      for (const h of WEEKLY_HOURS) {
        await db.query(
          `INSERT INTO doctor_schedules (doctor_id, weekday, start_time, end_time, slot_minutes, capacity)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [d.id, weekday, h.startTime, h.endTime, SLOT_MINUTES, h.overbook ? d.capacity : 1],
        );
      }
    }
  }

  await generateAllSlots(db);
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
