import type { Config } from '../config.js';

/**
 * Per-IP limits for public endpoints.
 *
 * These are deliberately generous. Indian mobile carriers put many subscribers behind one public
 * IP (carrier-grade NAT), so a tight per-IP limit would block real patients at 9 a.m. Per-IP limits
 * here only stop a single machine hammering the API. The real abuse controls are per patient
 * (see MAX_UPCOMING_ONLINE_BOOKINGS in booking.service.ts) and per staff session.
 */
export function limits(config: Config) {
  const on = (max: number, timeWindow: string) => (config.RATE_LIMIT ? { max, timeWindow } : false);
  return {
    booking: on(config.RATE_LIMIT_BOOKINGS_PER_MIN, '1 minute'),
    links: on(120, '1 minute'),
    login: on(20, '1 minute'),
  };
}
