import { zonedTime } from '../../lib/time.js';

/** One block of a doctor's week, e.g. Monday 09:00 to 13:00 in 15 minute slots, 2 per slot. */
export interface ScheduleRule {
  weekday: number; // ISO, Monday = 1
  startTime: string; // HH:MM
  endTime: string; // HH:MM
  slotMinutes: number;
  capacity: number;
}

export interface LeaveRange {
  startsOn: string; // YYYY-MM-DD, inclusive
  endsOn: string; // YYYY-MM-DD, inclusive
}

export interface PlannedSlot {
  startsAt: Date;
  endsAt: Date;
  capacity: number;
}

/**
 * Turns weekly rules into concrete slots for `days` days starting at `fromDate` (clinic-local
 * dates), skipping leave. Pure: the database part only inserts what this returns.
 */
export function expandSchedule(
  rules: ScheduleRule[],
  leave: LeaveRange[],
  fromDate: string,
  days: number,
  timeZone: string,
): PlannedSlot[] {
  const out: PlannedSlot[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(fromDate, i);
    if (leave.some((l) => date >= l.startsOn && date <= l.endsOn)) continue;
    const weekday = isoWeekday(date);
    for (const r of rules.filter((r) => r.weekday === weekday)) {
      let t = zonedTime(date, r.startTime, timeZone);
      const end = zonedTime(date, r.endTime, timeZone);
      while (t.getTime() + r.slotMinutes * 60_000 <= end.getTime()) {
        const next = new Date(t.getTime() + r.slotMinutes * 60_000);
        out.push({ startsAt: t, endsAt: next, capacity: r.capacity });
        t = next;
      }
    }
  }
  return out.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function isoWeekday(date: string): number {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay(); // Sunday = 0
  return day === 0 ? 7 : day;
}
