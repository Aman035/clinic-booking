import type { Deps } from '../../deps.js';
import { getSlot, type StaffAppointment } from './appointment.repo.js';

/**
 * Publishing happens after commit and is best effort: the booking is already durable. If Redis
 * is down, screens miss a live update but resync on reconnect and on their periodic refresh.
 * See docs/DESIGN.md (sections 7 and 8) for the transactional outbox we would add for guaranteed delivery.
 */
export async function publishAppointment(deps: Deps, appointment: StaffAppointment): Promise<void> {
  await safely(deps, () =>
    deps.bus.publish({ type: 'appointment.upserted', clinicId: appointment.clinicId, appointment }),
  );
}

export async function publishSlot(deps: Deps, slotId: string, clinicId: string): Promise<void> {
  await safely(deps, async () => {
    const slot = await getSlot(deps.db, slotId);
    if (slot) await deps.bus.publish({ type: 'slot.updated', clinicId, slot });
  });
}

async function safely(deps: Deps, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    deps.log.warn({ err }, 'failed to publish clinic event');
  }
}
