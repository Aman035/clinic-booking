import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { DUMMY_HASH, verifyPassword } from '../../lib/passwords.js';
import { hashToken } from '../../lib/tokens.js';

export interface StaffPrincipal {
  staffId: string;
  clinicId: string;
  name: string;
}

/** A receptionist's screen is open all day; one session covers a working day. */
const SESSION_TTL_HOURS = 12;
/** SSE tickets only need to live long enough for the browser to open the stream. */
const STREAM_TICKET_TTL_MS = 60_000;

export async function login(
  deps: Deps,
  email: string,
  password: string,
): Promise<{ token: string; staff: StaffPrincipal; clinicName: string; expiresAt: string }> {
  const { rows } = await deps.db.query<{
    id: string;
    clinic_id: string;
    name: string;
    password_hash: string;
    clinic_name: string;
  }>(
    `SELECT s.id, s.clinic_id, s.name, s.password_hash, c.name AS clinic_name
       FROM staff s JOIN clinics c ON c.id = s.clinic_id
      WHERE lower(s.email) = lower($1)`,
    [email],
  );
  const row = rows[0];
  // Hash against a dummy when the email is unknown, so timing does not reveal which emails exist.
  const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !ok) throw new AppError('UNAUTHORIZED', 'Wrong email or password');

  const token = randomBytes(32).toString('base64url');
  const { rows: s } = await deps.db.query<{ expires_at: Date }>(
    `INSERT INTO staff_sessions (token_hash, staff_id, expires_at)
     VALUES ($1, $2, now() + make_interval(hours => $3))
     RETURNING expires_at`,
    [hashToken(token), row.id, SESSION_TTL_HOURS],
  );
  return {
    token,
    staff: { staffId: row.id, clinicId: row.clinic_id, name: row.name },
    clinicName: row.clinic_name,
    expiresAt: s[0]!.expires_at.toISOString(),
  };
}

export async function authenticate(deps: Deps, token: string): Promise<StaffPrincipal> {
  const { rows } = await deps.db.query<{ staff_id: string; clinic_id: string; name: string }>(
    `SELECT st.id AS staff_id, st.clinic_id, st.name
       FROM staff_sessions ss JOIN staff st ON st.id = ss.staff_id
      WHERE ss.token_hash = $1 AND ss.revoked_at IS NULL AND ss.expires_at > now()`,
    [hashToken(token)],
  );
  const r = rows[0];
  if (!r) throw new AppError('UNAUTHORIZED', 'Please sign in again');
  return { staffId: r.staff_id, clinicId: r.clinic_id, name: r.name };
}

export async function logout(deps: Deps, token: string): Promise<void> {
  await deps.db.query(`UPDATE staff_sessions SET revoked_at = now() WHERE token_hash = $1`, [hashToken(token)]);
}

/**
 * EventSource cannot send an Authorization header, and a session token in a URL would end up in
 * logs. So the screen swaps its session for a short-lived, clinic-bound ticket and puts that in
 * the stream URL instead: "<clinicId>.<expiresMs>.<hmac>".
 */
export function issueStreamTicket(secret: string, clinicId: string, now = Date.now()): string {
  const payload = `${clinicId}.${now + STREAM_TICKET_TTL_MS}`;
  return `${payload}.${sign(secret, payload)}`;
}

export function verifyStreamTicket(secret: string, ticket: string, clinicId: string, now = Date.now()): boolean {
  const parts = ticket.split('.');
  if (parts.length !== 3) return false;
  const [id, exp, sig] = parts as [string, string, string];
  const expected = Buffer.from(sign(secret, `${id}.${exp}`));
  const given = Buffer.from(sig);
  return (
    id === clinicId &&
    Number(exp) > now &&
    expected.length === given.length &&
    timingSafeEqual(expected, given)
  );
}

function sign(secret: string, payload: string): string {
  // Domain-separated from patient link tokens, which use the same secret.
  return createHmac('sha256', secret).update(`stream-ticket:${payload}`).digest('base64url');
}
