import type { ScheduleRule } from './api';

/**
 * The API stores one rule per weekday. People think in blocks ("9 to 1, Monday to Saturday"), so
 * the editor shows blocks with day toggles and converts back to rules when saving.
 */
export interface HoursBlock {
  days: number[]; // ISO weekdays, Monday = 1
  startTime: string;
  endTime: string;
  slotMinutes: number;
  capacity: number;
}

export function groupRules(rules: ScheduleRule[]): HoursBlock[] {
  const blocks = new Map<string, HoursBlock>();
  for (const r of rules) {
    const key = `${r.startTime}|${r.endTime}|${r.slotMinutes}|${r.capacity}`;
    const block = blocks.get(key);
    if (block) block.days.push(r.weekday);
    else
      blocks.set(key, {
        days: [r.weekday],
        startTime: r.startTime,
        endTime: r.endTime,
        slotMinutes: r.slotMinutes,
        capacity: r.capacity,
      });
  }
  return [...blocks.values()]
    .map((b) => ({ ...b, days: [...new Set(b.days)].sort() }))
    .sort((a, b) => a.startTime.localeCompare(b.startTime));
}

export function expandBlocks(blocks: HoursBlock[]): ScheduleRule[] {
  return blocks.flatMap((b) =>
    b.days.map((weekday) => ({
      weekday,
      startTime: b.startTime,
      endTime: b.endTime,
      slotMinutes: b.slotMinutes,
      capacity: b.capacity,
    })),
  );
}
