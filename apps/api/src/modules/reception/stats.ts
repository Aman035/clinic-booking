import type { Queryable } from '../../db/pool.js';

/**
 * The numbers behind the product goals, for one clinic and one day. Each maps to a goal in the
 * README: no-shows, wait time, clinic cancellations, and messaging cost.
 */
export interface DayStats {
  appointments: number;
  confirmedPct: number | null;
  noShows: number;
  clinicCancellations: number;
  patientCancellations: number;
  /**
   * Minutes from when the patient should have been seen (slot start, or arrival if they came late)
   * to being called in. Early arrivals do not count as clinic-caused waiting.
   */
  avgWaitMinutes: number | null;
  p90WaitMinutes: number | null;
  waitlistFills: number;
  /** Messaging spend per appointment that went ahead, in paise, before GST. */
  messagePaisePerAppointment: number | null;
}

export async function dayStats(q: Queryable, clinicId: string, from: Date, to: Date): Promise<DayStats> {
  const { rows } = await q.query(
    `WITH day AS (
       SELECT a.*, s.starts_at,
              EXTRACT(epoch FROM a.called_in_at - greatest(a.checked_in_at, s.starts_at)) / 60 AS wait_min
         FROM appointments a JOIN slots s ON s.id = a.slot_id
        WHERE a.clinic_id = $1 AND s.starts_at >= $2 AND s.starts_at < $3
     )
     SELECT
       count(*) FILTER (WHERE status <> 'cancelled')::int AS appointments,
       round(100.0 * count(*) FILTER (WHERE confirmed_at IS NOT NULL AND status <> 'cancelled')
             / nullif(count(*) FILTER (WHERE status <> 'cancelled'), 0))::int AS "confirmedPct",
       count(*) FILTER (WHERE status = 'no_show')::int AS "noShows",
       count(*) FILTER (WHERE status = 'cancelled' AND cancelled_by = 'clinic')::int AS "clinicCancellations",
       count(*) FILTER (WHERE status = 'cancelled' AND cancelled_by = 'patient')::int AS "patientCancellations",
       -- greatest() ignores NULLs, so filter explicitly: only patients who were called in count.
       round(avg(greatest(wait_min, 0)) FILTER (WHERE wait_min IS NOT NULL))::int AS "avgWaitMinutes",
       round((percentile_cont(0.9) WITHIN GROUP (ORDER BY greatest(wait_min, 0))
              FILTER (WHERE wait_min IS NOT NULL))::numeric)::int AS "p90WaitMinutes",
       (SELECT count(*)::int FROM waitlist_offers o WHERE o.claimed_at IS NOT NULL
           AND o.slot_id IN (SELECT slot_id FROM day)) AS "waitlistFills",
       -- All spend tied to the day's slots (including waitlist offers and messages to people who
       -- later cancelled), divided by appointments that went ahead. Errs on the high side.
       (SELECT round(coalesce(sum(m.cost_paise), 0)::numeric
                     / nullif((SELECT count(*) FROM day WHERE status <> 'cancelled'), 0))::int
          FROM messages m
          LEFT JOIN waitlist_offers o ON o.id = m.waitlist_offer_id
         WHERE m.status = 'sent'
           AND (m.appointment_id IN (SELECT id FROM day) OR o.slot_id IN (SELECT slot_id FROM day))
       ) AS "messagePaisePerAppointment"
     FROM day`,
    [clinicId, from, to],
  );
  return rows[0];
}
