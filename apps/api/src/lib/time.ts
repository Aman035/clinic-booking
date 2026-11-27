/** Clinic-local day boundaries. All clinics are in India today, but nothing here assumes it. */

/** Returns the UTC instants for the start and end of `date` (YYYY-MM-DD) in `timeZone`. */
export function dayRange(date: string, timeZone: string): { from: Date; to: Date } {
  const from = zonedMidnight(date, timeZone);
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const to = zonedMidnight(next.toISOString().slice(0, 10), timeZone);
  return { from, to };
}

/** YYYY-MM-DD for an instant, as seen in `timeZone`. */
export function localDate(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
}

/** Builds the UTC instant for a local wall-clock time, e.g. ("2026-11-28", "09:30", "Asia/Kolkata"). */
export function zonedTime(date: string, hhmm: string, timeZone: string): Date {
  const guess = new Date(`${date}T${hhmm}:00Z`);
  return new Date(guess.getTime() - offsetMs(guess, timeZone));
}

function zonedMidnight(date: string, timeZone: string): Date {
  return zonedTime(date, '00:00', timeZone);
}

function offsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - instant.getTime();
}
