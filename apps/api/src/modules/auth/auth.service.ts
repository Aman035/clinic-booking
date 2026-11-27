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

/** Hex of the session token's SHA-256. Identifies a session without revealing the token. */
export type SessionKey = string;

/** Wrong passwords allowed per account in the window below, from any number of IPs. */
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MINUTES = 15;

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

  // Per-account limit, independent of IP. Applies to unknown emails too, so it reveals nothing.
  const { rows: f } = await deps.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM staff_login_failures
      WHERE email_lower = lower($1) AND at > now() - make_interval(mins => $2)`,
    [email, FAILURE_WINDOW_MINUTES],
  );
  if (f[0]!.n >= MAX_FAILURES) {
    throw new AppError('RATE_LIMITED', 'Too many failed sign-ins for this account. Try again in 15 minutes.');
  }

  // Hash against a dummy when the email is unknown, so timing does not reveal which emails exist.
  const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !ok) {
    await deps.db.query('INSERT INTO staff_login_failures (email_lower) VALUES (lower($1))', [email]);
    throw new AppError('UNAUTHORIZED', 'Wrong email or password');
  }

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

export function sessionKeyOf(token: string): SessionKey {
  return hashToken(token).toString('hex');
}

/** Of the given sessions, the ones that are still signed in. */
export async function activeSessions(deps: Deps, keys: SessionKey[]): Promise<Set<SessionKey>> {
  if (keys.length === 0) return new Set();
  const { rows } = await deps.db.query<{ key: string }>(
    `SELECT encode(token_hash, 'hex') AS key FROM staff_sessions
      WHERE token_hash = ANY($1::bytea[]) AND revoked_at IS NULL AND expires_at > now()`,
    [keys.map((k) => Buffer.from(k, 'hex'))],
  );
  return new Set(rows.map((r) => r.key));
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
 * logs. So the screen swaps its session for a short-lived ticket bound to its clinic and its
 * session, and puts that in the stream URL: "<clinicId>.<sessionKey>.<expiresMs>.<hmac>".
 * Because the ticket names the session, the stream is closed when that session signs out.
 */
export function issueStreamTicket(secret: string, clinicId: string, sessionKey: SessionKey, now = Date.now()): string {
  const payload = `${clinicId}.${sessionKey}.${now + STREAM_TICKET_TTL_MS}`;
  return `${payload}.${sign(secret, payload)}`;
}

/** Returns the session the ticket belongs to, or null if it is invalid, expired or for another clinic. */
export function verifyStreamTicket(
  secret: string,
  ticket: string,
  clinicId: string,
  now = Date.now(),
): SessionKey | null {
  const parts = ticket.split('.');
  if (parts.length !== 4) return null;
  const [id, key, exp, sig] = parts as [string, string, string, string];
  const expected = Buffer.from(sign(secret, `${id}.${key}.${exp}`));
  const given = Buffer.from(sig);
  const ok =
    id === clinicId &&
    /^[0-9a-f]{64}$/.test(key) &&
    Number(exp) > now &&
    expected.length === given.length &&
    timingSafeEqual(expected, given);
  return ok ? key : null;
}

function sign(secret: string, payload: string): string {
  // Domain-separated from patient link tokens, which use the same secret.
  return createHmac('sha256', secret).update(`stream-ticket:${payload}`).digest('base64url');
}
