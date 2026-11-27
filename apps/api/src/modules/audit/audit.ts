import type { Queryable } from '../../db/pool.js';

export type AuditActor = { kind: 'staff'; staffId: string } | { kind: 'patient' };

export interface AuditEntry {
  clinicId: string;
  actor: AuditActor;
  action: string;
  appointmentId?: string | null;
  detail?: Record<string, unknown>;
}

/** Call inside the same transaction as the change, so the log and the data cannot disagree. */
export async function audit(q: Queryable, e: AuditEntry): Promise<void> {
  await q.query(
    `INSERT INTO audit_log (clinic_id, actor, staff_id, action, appointment_id, detail)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      e.clinicId,
      e.actor.kind,
      e.actor.kind === 'staff' ? e.actor.staffId : null,
      e.action,
      e.appointmentId ?? null,
      JSON.stringify(e.detail ?? {}),
    ],
  );
}
