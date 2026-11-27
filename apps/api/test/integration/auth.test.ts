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

async function signIn(clinicId: string) {
  const staff = await makeStaff(ctx.db, clinicId);
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: staff.email, password: STAFF_PASSWORD } });
  return { staff, token: res.json().token as string, headers: { authorization: `Bearer ${res.json().token}` } };
}

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

describe('staff sign-in', () => {
  it('rejects a wrong password without saying whether the email exists', async () => {
    const { clinicId } = await makeSlot(ctx.db);
    const staff = await makeStaff(ctx.db, clinicId);
    const wrong = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: staff.email, password: 'nope' } });
    const unknown = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'who@x.example', password: 'nope' } });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual(unknown.json());
  });

  it('issues a session that works until logout', async () => {
    const { clinicId } = await makeSlot(ctx.db);
    const { headers } = await signIn(clinicId);

    expect((await app.inject({ method: 'GET', url: '/auth/me', headers })).json().clinicId).toBe(clinicId);
    await app.inject({ method: 'POST', url: '/auth/logout', headers });
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers })).statusCode).toBe(401);
  });

  it('rate limits sign-in attempts from one address', async () => {
    // Own app instance, so its in-memory limiter does not affect the other tests.
    const { app: limited } = await buildApp({ config: ctx.deps.config, db: ctx.db, bus: ctx.deps.bus, background: ctx.deps.background, logger: false });
    const codes: number[] = [];
    for (let i = 0; i < 22; i++) {
      // A different email each time, so only the per-address limit is in play.
      const res = await limited.inject({ method: 'POST', url: '/auth/login', payload: { email: `x${i}@x.example`, password: 'nope' } });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 20).every((c) => c === 401)).toBe(true);
    expect(codes.at(-1)).toBe(429);
    await limited.close();
  });

  it('ignores a spoofed X-Forwarded-For when no proxy is trusted', async () => {
    const { app: limited } = await buildApp({ config: ctx.deps.config, db: ctx.db, bus: ctx.deps.bus, background: ctx.deps.background, logger: false });
    const codes: number[] = [];
    for (let i = 0; i < 22; i++) {
      const res = await limited.inject({
        method: 'POST',
        url: '/auth/login',
        headers: { 'x-forwarded-for': `10.0.0.${i}` },
        payload: { email: `spoof${i}@x.example`, password: 'nope' },
      });
      codes.push(res.statusCode);
    }
    expect(codes.at(-1)).toBe(429);
    await limited.close();
  });

  it('limits failed sign-ins per account, whatever the address', async () => {
    const { clinicId } = await makeSlot(ctx.db);
    const staff = await makeStaff(ctx.db, clinicId);
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login',
        remoteAddress: `192.0.2.${i + 1}`,
        payload: { email: staff.email, password: 'wrong' },
      });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
    // Even the right password is refused until the window passes.
    const right = await app.inject({
      method: 'POST',
      url: '/auth/login',
      remoteAddress: '192.0.2.99',
      payload: { email: staff.email, password: STAFF_PASSWORD },
    });
    expect(right.statusCode).toBe(429);
  });

  it('keeps every reception route behind a session', async () => {
    for (const [method, url] of [
      ['GET', `/reception/board?date=${today()}`],
      ['POST', '/reception/stream-ticket'],
      ['GET', '/reception/audit'],
    ] as const) {
      expect((await app.inject({ method, url })).statusCode).toBe(401);
    }
  });
});

describe('clinic scoping', () => {
  it('stops staff from touching another clinic', async () => {
    const mine = await makeSlot(ctx.db);
    const theirs = await makeSlot(ctx.db, { capacity: 2 });
    const { headers } = await signIn(mine.clinicId);
    const booked = await app.inject({
      method: 'POST',
      url: '/bookings',
      payload: { slotId: theirs.slotId, name: 'Their patient', phone: '9812345678' },
    });
    const { rows } = await ctx.db.query('SELECT id FROM appointments');
    const theirAppointment = rows[0].id;
    expect(booked.statusCode).toBe(201);

    const attempts = await Promise.all([
      app.inject({ method: 'POST', url: `/reception/appointments/${theirAppointment}/cancel`, headers }),
      app.inject({ method: 'POST', url: '/reception/bookings', headers, payload: { slotId: theirs.slotId, name: 'X', phone: '9812345679' } }),
      app.inject({ method: 'PUT', url: `/reception/doctors/${theirs.doctorId}/running-late`, headers, payload: { minutes: 30 } }),
      app.inject({ method: 'PUT', url: `/reception/slots/${theirs.slotId}/capacity`, headers, payload: { capacity: 3 } }),
    ]);
    expect(attempts.map((r) => r.statusCode)).toEqual([404, 404, 404, 404]);

    const { rows: still } = await ctx.db.query('SELECT status FROM appointments WHERE id = $1', [theirAppointment]);
    expect(still[0].status).toBe('booked');
  });

  it('only opens the live stream with a fresh ticket for your own clinic', async () => {
    const mine = await makeSlot(ctx.db);
    const theirs = await makeSlot(ctx.db);
    const { headers } = await signIn(mine.clinicId);
    const { ticket } = (await app.inject({ method: 'POST', url: '/reception/stream-ticket', headers })).json();

    const wrongClinic = await app.inject({ method: 'GET', url: `/reception/stream?clinic=${theirs.clinicId}&ticket=${ticket}` });
    const forged = await app.inject({ method: 'GET', url: `/reception/stream?clinic=${mine.clinicId}&ticket=${ticket}x` });
    expect(wrongClinic.statusCode).toBe(401);
    expect(forged.statusCode).toBe(401);
  });
});

describe('audit log', () => {
  it('records who booked, changed and cancelled', async () => {
    const { slotId, clinicId } = await makeSlot(ctx.db);
    const { staff, headers } = await signIn(clinicId);

    const booked = await app.inject({
      method: 'POST',
      url: '/reception/bookings',
      headers,
      payload: { slotId, name: 'Ravi', phone: '9812345670' },
    });
    const token = new URL(booked.json().manageUrl.replace('#/', '')).pathname.split('/').pop();
    await app.inject({ method: 'POST', url: `/links/${token}/confirm` });
    await app.inject({ method: 'POST', url: `/reception/appointments/${booked.json().appointment.id}/cancel`, headers });

    const log = (await app.inject({ method: 'GET', url: '/reception/audit', headers })).json();
    expect(log.map((e: { action: string; actor: string; staffName: string | null }) => [e.action, e.actor, e.staffName])).toEqual([
      ['appointment.cancel', 'staff', 'Staff ' + staff.email.match(/staff(\d+)/)![1]],
      ['appointment.confirm', 'patient', null],
      ['appointment.booked', 'staff', 'Staff ' + staff.email.match(/staff(\d+)/)![1]],
    ]);
  });
});
