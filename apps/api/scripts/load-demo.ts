/**
 * Load demo: N people try to take the same freed slot at the same moment. Exactly one gets it.
 *
 *   npm run demo                       # against http://localhost:3000, 200 attempts
 *   API_URL=https://... npm run demo   # against a deployed API
 *   ATTEMPTS=500 npm run demo
 *
 * It signs in as a seeded receptionist (DEMO_STAFF_EMAIL / DEMO_STAFF_PASSWORD) only to read the
 * clinic board afterwards and verify the result from the server's side.
 *
 * Steps: pick a free single-seat slot, book it, cancel it (the slot is now "freed"), then fire
 * N bookings for it from N different patients in the same tick, and check the outcome both from
 * the HTTP responses and from the server's own view of the slot.
 */
import { randomUUID } from 'node:crypto';

const API = (process.env.API_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const ATTEMPTS = Number(process.env.ATTEMPTS ?? 200);
const STAFF_EMAIL = process.env.DEMO_STAFF_EMAIL ?? 'reception@koramangala.example';
const STAFF_PASSWORD = process.env.DEMO_STAFF_PASSWORD ?? process.env.SEED_STAFF_PASSWORD ?? 'clinic-demo-123';
let authHeader: Record<string, string> = {};

interface Slot { id: string; startsAt: string; seatsLeft: number }
interface Clinic { id: string; name: string; timezone: string }
interface Doctor { id: string; name: string }

async function api<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(init?.headers ?? {}) },
  });
  return { status: res.status, body: (await res.json()) as T };
}

function randomPhone(i: number, base: number): string {
  return `9${String((base + i) % 1_000_000_000).padStart(9, '0')}`;
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

async function signIn(): Promise<string> {
  const attempt = () =>
    api<{ token: string; staff: { clinicId: string } }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: STAFF_EMAIL, password: STAFF_PASSWORD }),
    });
  let res = await attempt();
  // Sign-in is rate limited; if a lot of demos ran in the last minute, wait it out once.
  if (res.status === 429) {
    console.log('Sign-in is rate limited right now, waiting a minute...');
    await new Promise((r) => setTimeout(r, 61_000));
    res = await attempt();
  }
  if (res.status !== 200) throw new Error(`could not sign in as ${STAFF_EMAIL} (${res.status}). Set DEMO_STAFF_EMAIL / DEMO_STAFF_PASSWORD.`);
  authHeader = { authorization: `Bearer ${res.body.token}` };
  return res.body.staff.clinicId;
}

async function findSingleSeatSlot(clinicId: string): Promise<{ clinic: Clinic; doctor: Doctor; slot: Slot; date: string }> {
  const { body: all } = await api<Clinic[]>('/clinics');
  const clinics = all.filter((c) => c.id === clinicId);
  for (let day = 1; day <= 6; day++) {
    for (const clinic of clinics) {
      const date = new Intl.DateTimeFormat('en-CA', { timeZone: clinic.timezone }).format(
        new Date(Date.now() + day * 86_400_000),
      );
      const { body: doctors } = await api<Doctor[]>(`/clinics/${clinic.id}/doctors`);
      for (const doctor of doctors) {
        const { body: slots } = await api<Slot[]>(`/doctors/${doctor.id}/slots?date=${date}`);
        const free = slots.filter((s) => s.seatsLeft === 1);
        // Board check: only use slots with capacity 1, so "exactly one" is the right expectation.
        const board = await api<{ slots: Array<{ id: string; capacity: number }> }>(
          `/reception/board?date=${date}`,
          { headers: authHeader },
        );
        const singles = new Set(board.body.slots.filter((s) => s.capacity === 1).map((s) => s.id));
        const candidates = free.filter((s) => singles.has(s.id));
        if (candidates.length > 0) {
          const slot = candidates[Math.floor(Math.random() * candidates.length)]!;
          return { clinic, doctor, slot, date };
        }
      }
    }
  }
  throw new Error('No free single-seat slot found. Run the seed (npm run seed) and try again.');
}

async function main(): Promise<void> {
  console.log(`\nLoad demo against ${API}\n`);
  const clinicId = await signIn();
  const { clinic, doctor, slot, date } = await findSingleSeatSlot(clinicId);
  const when = new Intl.DateTimeFormat('en-IN', { timeZone: clinic.timezone, dateStyle: 'medium', timeStyle: 'short' })
    .format(new Date(slot.startsAt));
  console.log(`Slot:   ${doctor.name}, ${clinic.name}, ${when} (capacity 1)`);

  // 1. Someone books it, then cancels. The slot is now freed.
  const first = await api<{ linkToken: string }>('/bookings', {
    method: 'POST',
    headers: { 'idempotency-key': randomUUID() },
    body: JSON.stringify({ slotId: slot.id, name: 'Original Patient', phone: randomPhone(0, Date.now() % 1e8) }),
  });
  if (first.status !== 201) throw new Error(`setup booking failed: ${first.status} ${JSON.stringify(first.body)}`);
  const cancel = await api(`/links/${first.body.linkToken}/cancel`, { method: 'POST' });
  if (cancel.status !== 200) throw new Error(`setup cancel failed: ${cancel.status}`);
  console.log('Setup:  booked by one patient, then cancelled. Slot is free again.\n');

  // 2. N different patients go for it at once.
  const base = Math.floor(Math.random() * 1e8);
  const bodies = Array.from({ length: ATTEMPTS }, (_, i) =>
    JSON.stringify({ slotId: slot.id, name: `Patient ${i + 1}`, phone: randomPhone(i + 1, base) }),
  );
  console.log(`Firing ${ATTEMPTS} concurrent booking requests for that slot...`);

  const started = performance.now();
  const results = await Promise.all(
    bodies.map(async (body) => {
      const t0 = performance.now();
      try {
        const res = await fetch(`${API}/bookings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
          body,
        });
        const json = (await res.json()) as { error?: { code: string } };
        return { status: res.status, code: json.error?.code, ms: performance.now() - t0 };
      } catch (err) {
        return { status: 0, code: (err as Error).message, ms: performance.now() - t0 };
      }
    }),
  );
  const wall = performance.now() - started;

  const succeeded = results.filter((r) => r.status === 201).length;
  const slotFull = results.filter((r) => r.status === 409 && r.code === 'SLOT_FULL').length;
  const other = results.length - succeeded - slotFull;
  const latencies = results.map((r) => r.ms).sort((a, b) => a - b);

  // 3. Ask the server what actually happened to the slot.
  const board = await api<{
    slots: Array<{ id: string; capacity: number; bookedCount: number }>;
    appointments: Array<{ slotId: string; status: string }>;
  }>(`/reception/board?date=${date}`, { headers: authHeader });
  const serverSlot = board.body.slots.find((s) => s.id === slot.id);
  const live = board.body.appointments.filter((a) => a.slotId === slot.id && a.status !== 'cancelled').length;

  console.log('');
  console.log(`  ${succeeded} succeeded, ${slotFull} rejected (SLOT_FULL)${other ? `, ${other} other errors` : ''}`);
  console.log('');
  console.log(`  Server view: booked_count=${serverSlot?.bookedCount}/${serverSlot?.capacity}, live appointments on slot=${live}`);
  console.log(
    `  Latency (ms): p50=${percentile(latencies, 50).toFixed(0)} p95=${percentile(latencies, 95).toFixed(0)} ` +
      `max=${latencies.at(-1)!.toFixed(0)}, wall=${wall.toFixed(0)}`,
  );
  if (other) {
    const codes = new Map<string, number>();
    for (const r of results.filter((r) => r.status !== 201 && r.code !== 'SLOT_FULL')) {
      const k = `${r.status} ${r.code ?? ''}`;
      codes.set(k, (codes.get(k) ?? 0) + 1);
    }
    console.log('  Other responses:', Object.fromEntries(codes));
  }

  const pass = succeeded === 1 && slotFull === ATTEMPTS - 1 && serverSlot?.bookedCount === 1 && live === 1;
  console.log(`\n${pass ? 'PASS' : 'FAIL'}: exactly one booking ${pass ? 'won' : 'did not win'} the slot.\n`);
  process.exit(pass ? 0 : 1);
}

main().catch((err) => {
  console.error(`\nDemo could not run: ${(err as Error).message}\n`);
  process.exit(2);
});
