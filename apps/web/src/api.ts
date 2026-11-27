/**
 * Small fetch wrapper tuned for patchy mobile data:
 * - every request has a timeout, so a dead connection fails instead of hanging
 * - requests that are safe to repeat are retried with backoff (GETs, and POSTs the server treats
 *   as idempotent: bookings carry an Idempotency-Key, confirm/cancel are idempotent by design)
 * - errors come back as ApiError with the server's error code, so screens can react precisely
 */
import { getSession, setSession } from './session';

export const API_URL = (import.meta.env.VITE_API_URL ?? 'http://localhost:3000').replace(/\/$/, '');

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT';
  body?: unknown;
  idempotencyKey?: string;
  /** Retry on network errors and 5xx. Only for requests that are safe to repeat. */
  retry?: boolean;
  timeoutMs?: number;
  /** Send the staff session. A 401 then signs the screen out. */
  auth?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const retries = (opts.retry ?? method === 'GET') ? 2 : 0;

  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10_000);
    try {
      const headers: Record<string, string> = {};
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
      if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
      if (opts.auth) {
        const session = getSession();
        if (session) headers['Authorization'] = `Bearer ${session.token}`;
      }

      const res = await fetch(`${API_URL}${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: controller.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json as T;

      const err = new ApiError(
        res.status,
        json?.error?.code ?? 'UNKNOWN',
        json?.error?.message ?? res.statusText,
      );
      if (opts.auth && res.status === 401) setSession(null);
      if (res.status < 500 || attempt >= retries) throw err;
    } catch (err) {
      if (err instanceof ApiError && err.status < 500) throw err;
      if (attempt >= retries) {
        if (err instanceof ApiError) throw err;
        throw new ApiError(0, 'NETWORK', 'No connection. Check your internet and try again.');
      }
    } finally {
      clearTimeout(timer);
    }
    await sleep(500 * 2 ** attempt);
  }
}

export function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

// Shapes returned by the API.
export interface Clinic {
  id: string;
  slug: string;
  name: string;
  address: string;
  timezone: string;
}
export interface Doctor {
  id: string;
  name: string;
  specialty: string;
  runningLateMinutes: number;
  /** Board only: people on the waitlist for this doctor on the board's day. */
  waiting?: number;
}
export interface Slot {
  id: string;
  startsAt: string;
  endsAt: string;
  seatsLeft: number;
}

export type AppointmentStatus =
  | 'booked'
  | 'confirmed'
  | 'checked_in'
  | 'in_consultation'
  | 'completed'
  | 'no_show'
  | 'cancelled';

export interface PatientView {
  status: AppointmentStatus;
  startsAt: string;
  endsAt: string;
  timezone: string;
  clinic: { name: string; address: string };
  doctor: { name: string; specialty: string; runningLateMinutes: number };
  canConfirm: boolean;
  canCancel: boolean;
}

export interface StaffAppointment {
  id: string;
  slotId: string;
  doctorId: string;
  clinicId: string;
  status: AppointmentStatus;
  source: 'online' | 'phone';
  patientName: string;
  patientPhone: string;
  visitReason: string | null;
  startsAt: string;
  endsAt: string;
  cancelledBy: 'patient' | 'clinic' | null;
  createdAt: string;
  confirmedAt: string | null;
  checkedInAt: string | null;
  calledInAt: string | null;
}

export interface DayStats {
  appointments: number;
  confirmedPct: number | null;
  noShows: number;
  clinicCancellations: number;
  patientCancellations: number;
  avgWaitMinutes: number | null;
  p90WaitMinutes: number | null;
  waitlistFills: number;
  messagePaisePerAppointment: number | null;
}

export interface BoardSlot {
  id: string;
  doctorId: string;
  startsAt: string;
  endsAt: string;
  capacity: number;
  bookedCount: number;
  closed: boolean;
}

export interface ScheduleRule {
  weekday: number;
  startTime: string;
  endTime: string;
  slotMinutes: number;
  capacity: number;
}

export interface Board {
  clinic: Clinic;
  date: string;
  doctors: Doctor[];
  slots: BoardSlot[];
  appointments: StaffAppointment[];
  stats: DayStats;
}
