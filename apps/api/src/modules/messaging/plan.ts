/**
 * Decides which messages an appointment gets. Pure, so it is unit tested directly.
 *
 * Budget: under Rs 1 per appointment. We send at most two utility messages:
 *   1. a booking confirmation with the link to cancel or pick another time, straight away
 *   2. one reminder, 24h before if there is time, otherwise 2h before
 * A reminder that would land within an hour of booking is skipped; the confirmation covers it.
 * A clinic-initiated cancellation adds one more notice (see appointment.service.ts).
 */
export type MessageKind = 'booking_confirmation' | 'reminder';

export interface PlannedMessage {
  kind: MessageKind;
  sendAt: Date;
}

const HOUR = 60 * 60 * 1000;

export function planMessages(startsAt: Date, now: Date): PlannedMessage[] {
  const planned: PlannedMessage[] = [{ kind: 'booking_confirmation', sendAt: now }];
  const lead = startsAt.getTime() - now.getTime();

  if (lead >= 25 * HOUR) {
    planned.push({ kind: 'reminder', sendAt: new Date(startsAt.getTime() - 24 * HOUR) });
  } else if (lead >= 3 * HOUR) {
    planned.push({ kind: 'reminder', sendAt: new Date(startsAt.getTime() - 2 * HOUR) });
  }
  return planned;
}
