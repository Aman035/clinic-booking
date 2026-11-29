const TZ = 'Asia/Kolkata';

export function formatTime(iso: string, timeZone = TZ): string {
  return new Intl.DateTimeFormat('en-IN', { timeZone, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}

export function formatDay(iso: string, timeZone = TZ): string {
  return new Intl.DateTimeFormat('en-IN', { timeZone, weekday: 'long', day: 'numeric', month: 'long' }).format(
    new Date(iso),
  );
}

/** YYYY-MM-DD in the clinic's timezone, `offset` days from today. */
export function isoDate(offset = 0, timeZone = TZ): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(Date.now() + offset * 86_400_000));
}

export function dayChip(
  offset: number,
  timeZone = TZ,
): { iso: string; label: string; sub: string; full: string } {
  const d = new Date(Date.now() + offset * 86_400_000);
  const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-IN', { timeZone, ...o }).format(d);
  // Compact enough that a whole week fits in one row on a 320px phone: "Tue" over "1".
  const label = offset === 0 ? 'Today' : fmt({ weekday: 'short' });
  const full = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
  return { iso: isoDate(offset, timeZone), label, sub: fmt({ day: 'numeric' }), full };
}

export const STATUS_LABEL: Record<string, string> = {
  booked: 'Booked',
  checked_in: 'Checked in',
  in_consultation: 'With doctor',
  completed: 'Done',
  no_show: 'No-show',
  cancelled: 'Cancelled',
};
