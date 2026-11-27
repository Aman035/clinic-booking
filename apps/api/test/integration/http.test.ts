import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server.js';
import { createTestContext, makeSlot, makeStaff, resetDb, STAFF_PASSWORD } from '../helpers.js';

const ctx = createTestContext(5);
let app: FastifyInstance;

beforeAll(async () => {
  ({ app } = await buildApp({ config: ctx.deps.config, db: ctx.db, bus: ctx.deps.bus, background: ctx.deps.background, logger: false }));
});
afterAll(async () => {
  await app.close();
  await ctx.close();
});
beforeEach(() => resetDb(ctx.db, ctx.deps.background));

/** Creates a receptionist for the clinic and returns auth headers for their session. */
async function signIn(clinicId: string): Promise<{ authorization: string }> {
  const staff = await makeStaff(ctx.db, clinicId);
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: staff.email, password: STAFF_PASSWORD } });
  return { authorization: `Bearer ${res.json().token}` };
}

describe('HTTP API', () => {
  it('books a slot and returns a manage link on the web app', async () => {
    const { slotId } = await makeSlot(ctx.db);
    const res = await app.inject({
      method: 'POST',
      url: '/bookings',
      headers: { 'idempotency-key': 'key-12345678' },
      payload: { slotId, name: 'Asha', phone: '98123 45678' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().manageUrl).toMatch(/^http:\/\/web\.test\/#\/a\/[A-Za-z0-9_-]{22}$/);

    const retry = await app.inject({
      method: 'POST',
      url: '/bookings',
      headers: { 'idempotency-key': 'key-12345678' },
      payload: { slotId, name: 'Asha', phone: '98123 45678' },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().replayed).toBe(true);
  });

  it('returns a typed error when the slot is taken', async () => {
    const { slotId } = await makeSlot(ctx.db);
    await app.inject({ method: 'POST', url: '/bookings', payload: { slotId, name: 'A', phone: '9812345678' } });
    const res = await app.inject({ method: 'POST', url: '/bookings', payload: { slotId, name: 'B', phone: '9812345679' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('SLOT_FULL');
  });

  it('lists only slots that still have a seat', async () => {
    const { slotId, doctorId } = await makeSlot(ctx.db, { startsInMinutes: 120 });
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(
      new Date(Date.now() + 120 * 60_000),
    );
    const list = () => app.inject({ method: 'GET', url: `/doctors/${doctorId}/slots?date=${date}` }).then((r) => r.json());

    expect(await list()).toHaveLength(1);
    await app.inject({ method: 'POST', url: '/bookings', payload: { slotId, name: 'A', phone: '9812345678' } });
    expect(await list()).toHaveLength(0);
  });

  it('lets the clinic raise a slot capacity but not below seats taken', async () => {
    const { slotId, clinicId } = await makeSlot(ctx.db, { capacity: 1 });
    const headers = await signIn(clinicId);
    await app.inject({ method: 'POST', url: '/bookings', payload: { slotId, name: 'A', phone: '9812345678' } });

    const up = await app.inject({ method: 'PUT', url: `/reception/slots/${slotId}/capacity`, headers, payload: { capacity: 2 } });
    expect(up.json()).toMatchObject({ capacity: 2, bookedCount: 1 });
    const second = await app.inject({ method: 'POST', url: '/bookings', payload: { slotId, name: 'B', phone: '9812345679' } });
    expect(second.statusCode).toBe(201);

    const down = await app.inject({ method: 'PUT', url: `/reception/slots/${slotId}/capacity`, headers, payload: { capacity: 1 } });
    expect(down.statusCode).toBe(409);
  });

  it('keeps the dev inbox off unless DEV_INBOX is set', async () => {
    const res = await app.inject({ method: 'GET', url: '/dev/inbox?phone=9812345678' });
    expect(res.statusCode).toBe(404);
  });

  it('validates input', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/bookings',
      payload: { slotId: 'nope', name: '', phone: '123' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.issues.map((i: { path: string }) => i.path).sort()).toEqual(['name', 'phone', 'slotId']);
  });

  it('marks patient link responses as not cacheable', async () => {
    const { slotId } = await makeSlot(ctx.db);
    const booked = await app.inject({ method: 'POST', url: '/bookings', payload: { slotId, name: 'A', phone: '9812345678' } });
    const res = await app.inject({ method: 'GET', url: `/links/${booked.json().linkToken}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('serves the receptionist board, including phone bookings with their reason', async () => {
    const { slotId, clinicId } = await makeSlot(ctx.db, { startsInMinutes: 120 });
    const headers = await signIn(clinicId);
    await app.inject({
      method: 'POST',
      url: '/reception/bookings',
      headers,
      payload: { slotId, name: 'Ravi', phone: '9812345670', reason: 'follow-up' },
    });
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(
      new Date(Date.now() + 120 * 60_000),
    );
    const res = await app.inject({ method: 'GET', url: `/reception/board?date=${date}`, headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().appointments[0]).toMatchObject({ source: 'phone', patientName: 'Ravi', visitReason: 'follow-up' });
  });
});
