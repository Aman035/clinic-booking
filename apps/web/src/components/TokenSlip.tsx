import { formatDay, formatTime, STATUS_LABEL } from '../format';
import type { AppointmentStatus } from '../api';

interface Props {
  startsAt: string;
  timezone?: string;
  doctor: { name: string; specialty: string };
  clinic: { name: string; address: string };
  status: AppointmentStatus;
}

/** The appointment, drawn like the paper token a clinic hands you at the desk. */
export function TokenSlip({ startsAt, timezone, doctor, clinic, status }: Props) {
  return (
    <section className={`slip slip--${status}`} aria-label="Your appointment">
      <span className={`pill pill--${status}`}>{STATUS_LABEL[status]}</span>
      <p className="slip__time">{formatTime(startsAt, timezone)}</p>
      <p className="slip__day">{formatDay(startsAt, timezone)}</p>
      <div className="slip__tear" aria-hidden="true" />
      <p className="slip__doctor">
        {doctor.name}
        <span>{doctor.specialty}</span>
      </p>
      <p className="slip__clinic">
        {clinic.name}
        <span>{clinic.address}</span>
      </p>
    </section>
  );
}
