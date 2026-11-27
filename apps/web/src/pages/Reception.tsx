import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  api,
  API_URL,
  ApiError,
  newIdempotencyKey,
  type Board,
  type BoardSlot,
  type Doctor,
  type DayStats,
  type ScheduleRule,
  type StaffAppointment,
} from '../api';
import { formatDay, formatTime, isoDate, STATUS_LABEL } from '../format';
import { getSession, onSessionChange, setSession, type StaffSession } from '../session';
import { Brand } from '../components/Brand';

/**
 * The receptionist screen: the clinic's day on one board, kept live over SSE.
 * Phone bookings are made here; patient confirmations and cancellations show up here instantly.
 */
export default function ReceptionPage() {
  const [session, setLocal] = useState<StaffSession | null>(getSession);
  useEffect(() => onSessionChange(() => setLocal(getSession())), []);
  return session ? <ClinicBoard session={session} /> : <SignIn />;
}

function SignIn() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      setSession(
        await api<StaffSession>('/auth/login', {
          method: 'POST',
          body: { email: form.get('email'), password: form.get('password') },
        }),
      );
    } catch (err) {
      const e = err as ApiError;
      setError(e.code === 'UNAUTHORIZED' ? 'Wrong email or password.' : e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page page--narrow">
      <div className="signin-brand">
        <Brand />
      </div>
      <h1>Reception sign-in</h1>
      <p className="muted">Use your clinic's reception account.</p>
      <form onSubmit={submit}>
        <label>
          Email
          <input name="email" type="email" required autoComplete="username" />
        </label>
        <label>
          Password
          <input name="password" type="password" required autoComplete="current-password" />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="btn btn--primary btn--wide" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
      <p className="muted small">
        Demo accounts: reception@indiranagar.example, reception@koramangala.example,
        reception@whitefield.example. Password in the README.
      </p>
    </main>
  );
}

type Live = 'connecting' | 'live' | 'reconnecting';

function useBoard(clinicId: string, date: string) {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Live>('connecting');
  const [flash, setFlash] = useState<Set<string>>(new Set());

  const reload = useCallback(() => {
    api<Board>(`/reception/board?date=${date}`, { auth: true })
      .then((b) => {
        setBoard(b);
        setError(null);
      })
      .catch((e: ApiError) => setError(e.message));
  }, [clinicId, date]);

  const markChanged = (id: string) => {
    setFlash((f) => new Set(f).add(id));
    setTimeout(
      () =>
        setFlash((f) => {
          const next = new Set(f);
          next.delete(id);
          return next;
        }),
      2500,
    );
  };

  const upsertAppointment = useCallback((a: StaffAppointment) => {
    setBoard((b) => {
      if (!b) return b;
      const rest = b.appointments.filter((x) => x.id !== a.id);
      if (!b.slots.some((s) => s.id === a.slotId)) return b; // another day
      return { ...b, appointments: [...rest, a] };
    });
  }, []);

  useEffect(reload, [reload]);

  useEffect(() => {
    // The stream URL carries a one-minute ticket (EventSource cannot send auth headers), so we
    // handle reconnects ourselves: on any error, close, get a fresh ticket, reopen with backoff.
    // On every (re)connect we reload the board, so anything missed is picked up.
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    // The day's numbers are computed on the server; refresh them shortly after a burst of changes.
    let numbersTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshNumbersSoon = () => {
      clearTimeout(numbersTimer);
      numbersTimer = setTimeout(reload, 1500);
    };
    let closed = false;

    const connect = async () => {
      try {
        const { ticket } = await api<{ ticket: string }>('/reception/stream-ticket', {
          method: 'POST',
          auth: true,
        });
        if (closed) return;
        es = new EventSource(
          `${API_URL}/reception/stream?clinic=${clinicId}&ticket=${encodeURIComponent(ticket)}`,
        );
        attach(es);
      } catch {
        scheduleRetry();
      }
    };
    const scheduleRetry = () => {
      if (closed) return;
      setLive('reconnecting');
      retryTimer = setTimeout(connect, Math.min(30_000, 1_000 * 2 ** attempt++));
    };

    const attach = (es: EventSource) => {
      es.onopen = () => {
        attempt = 0;
        reload();
        setLive('live');
      };
      es.onerror = () => {
        es.close();
        scheduleRetry();
      };
      es.addEventListener('appointment.upserted', (e) => {
        const { appointment } = JSON.parse((e as MessageEvent).data) as {
          appointment: StaffAppointment;
        };
        upsertAppointment(appointment);
        refreshNumbersSoon();
        markChanged(appointment.id);
      });
      es.addEventListener('board.changed', () => reload());
      es.addEventListener('slot.updated', (e) => {
        const { slot } = JSON.parse((e as MessageEvent).data) as { slot: BoardSlot };
        setBoard(
          (b) =>
            b && { ...b, slots: b.slots.map((s) => (s.id === slot.id ? { ...s, ...slot } : s)) },
        );
      });
      es.addEventListener('doctor.updated', (e) => {
        const { doctor } = JSON.parse((e as MessageEvent).data) as { doctor: Doctor };
        setBoard(
          (b) =>
            b && {
              ...b,
              doctors: b.doctors.map((d) => (d.id === doctor.id ? { ...d, ...doctor } : d)),
            },
        );
      });
    };

    void connect();
    // Belt and braces: a full refresh every minute in case an event was dropped.
    const timer = setInterval(reload, 60_000);
    return () => {
      closed = true;
      es?.close();
      clearTimeout(retryTimer);
      clearTimeout(numbersTimer);
      clearInterval(timer);
    };
  }, [clinicId, reload, upsertAppointment]);

  return { board, error, live, flash, reload, upsertAppointment };
}

function ClinicBoard({ session }: { session: StaffSession }) {
  const clinicId = session.staff.clinicId;
  const [date, setDate] = useState(isoDate(0));
  const { board, error, live, flash, upsertAppointment } = useBoard(clinicId, date);
  const [booking, setBooking] = useState<{ slot: BoardSlot; doctor: Doctor } | null>(null);
  const [hoursFor, setHoursFor] = useState<Doctor | null>(null);

  const rows = useMemo(() => {
    if (!board) return [];
    const times = [...new Set(board.slots.map((s) => s.startsAt))].sort();
    return times.map((t) => ({
      startsAt: t,
      cells: board.doctors.map((d) => {
        const slot = board.slots.find((s) => s.doctorId === d.id && s.startsAt === t);
        const appts = slot
          ? board.appointments.filter((a) => a.slotId === slot.id && a.status !== 'cancelled')
          : [];
        return { doctor: d, slot, appts };
      }),
    }));
  }, [board]);

  const counts = useMemo(() => {
    const c = { booked: 0, confirmed: 0, checked_in: 0, cancelled: 0 } as Record<string, number>;
    for (const a of board?.appointments ?? []) c[a.status] = (c[a.status] ?? 0) + 1;
    return c;
  }, [board]);

  if (error && !board)
    return (
      <main className="page">
        <p className="error">{error}</p>
      </main>
    );
  if (!board)
    return (
      <main className="page">
        <p className="muted">Loading board…</p>
      </main>
    );

  const days = [0, 1, 2, 3, 4, 5, 6].map((o) => isoDate(o));
  const now = Date.now();

  return (
    <div className="board">
      <header className="topbar">
        <div className="topbar__left">
          <Brand />
          <div className="topbar__clinic">
            <h1>{board.clinic.name}</h1>
            <p>{formatDay(`${date}T06:30:00Z`)}</p>
          </div>
        </div>
        <div className="topbar__right">
          <label className="field-inline">
            <span className="visually-hidden">Day</span>
            <select value={date} onChange={(e) => setDate(e.target.value)}>
              {days.map((d) => (
                <option key={d} value={d}>
                  {formatDay(`${d}T06:30:00Z`)}
                </option>
              ))}
            </select>
          </label>
          <span className={`live live--${live}`} role="status">
            {live === 'live' ? 'Live' : live === 'connecting' ? 'Connecting' : 'Reconnecting'}
          </span>
          <span className="topbar__user">{session.staff.name}</span>
          <button
            className="btn btn--ghost btn--sm"
            onClick={() => {
              void api('/auth/logout', { method: 'POST', auth: true }).catch(() => undefined);
              setSession(null);
            }}
          >
            Sign out
          </button>
        </div>
      </header>

      <main className="board__body">
        <section className="summary" aria-label="The day at a glance">
          <dl className="summary__group">
            <div>
              <dt>Not confirmed</dt>
              <dd>{counts.booked}</dd>
            </div>
            <div>
              <dt>Confirmed</dt>
              <dd>{counts.confirmed}</dd>
            </div>
            <div>
              <dt>Checked in</dt>
              <dd>{counts.checked_in}</dd>
            </div>
            <div>
              <dt>Cancelled</dt>
              <dd>{counts.cancelled}</dd>
            </div>
          </dl>
          <DayNumbers stats={board.stats} />
        </section>

        <div className="grid-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col" className="grid__time">
                  Time
                </th>
                {board.doctors.map((d) => (
                  <th scope="col" key={d.id}>
                    {d.name}
                    <span className="muted small">{d.specialty}</span>
                    {d.waiting ? (
                      <span className="waiting small">{d.waiting} on waitlist</span>
                    ) : null}
                    <RunningLate doctor={d} />
                    <button className="linklike small" onClick={() => setHoursFor(d)}>
                      Hours and leave
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.startsAt}
                  className={new Date(r.startsAt).getTime() < now ? 'grid__past' : undefined}
                >
                  <th scope="row" className="grid__time">
                    {formatTime(r.startsAt)}
                  </th>
                  {r.cells.map(({ doctor, slot, appts }) => (
                    <td key={doctor.id}>
                      {appts.map((a) => (
                        <AppointmentChip
                          key={a.id}
                          appt={a}
                          flash={flash.has(a.id)}
                          onChange={upsertAppointment}
                        />
                      ))}
                      {slot?.closed && <p className="closed small">Closed</p>}
                      {slot && !slot.closed && new Date(slot.startsAt).getTime() > now && (
                        <div className="slot-tools">
                          {slot.bookedCount < slot.capacity && (
                            <button className="add" onClick={() => setBooking({ slot, doctor })}>
                              Book
                              {slot.capacity > 1
                                ? ` (${slot.capacity - slot.bookedCount} left)`
                                : ''}
                            </button>
                          )}
                          <SeatsControl slot={slot} />
                        </div>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {booking && (
          <PhoneBooking
            {...booking}
            onClose={() => setBooking(null)}
            onBooked={upsertAppointment}
          />
        )}
        {hoursFor && <HoursAndLeave doctor={hoursFor} onClose={() => setHoursFor(null)} />}
      </main>
    </div>
  );
}

/** The day's numbers behind the product goals. Wait time counts from slot start (or late arrival). */
function DayNumbers({ stats }: { stats: DayStats }) {
  const dash = (v: number | null, unit = '') => (v === null ? 'n/a' : `${v}${unit}`);
  const rupees =
    stats.messagePaisePerAppointment === null
      ? 'n/a'
      : `₹${(stats.messagePaisePerAppointment / 100).toFixed(2)}`;
  return (
    <dl className="summary__group summary__group--metrics" aria-label="Today's numbers">
      <div>
        <dt>Avg wait</dt>
        <dd>{dash(stats.avgWaitMinutes, ' min')}</dd>
      </div>
      <div>
        <dt>90% seen within</dt>
        <dd>{dash(stats.p90WaitMinutes, ' min')}</dd>
      </div>
      <div>
        <dt>Confirmed</dt>
        <dd>{dash(stats.confirmedPct, '%')}</dd>
      </div>
      <div>
        <dt>No-shows</dt>
        <dd>{stats.noShows}</dd>
      </div>
      <div>
        <dt>Cancelled by clinic</dt>
        <dd>{stats.clinicCancellations}</dd>
      </div>
      <div>
        <dt>Refilled from waitlist</dt>
        <dd>{stats.waitlistFills}</dd>
      </div>
      <div>
        <dt>Messages per appt</dt>
        <dd>{rupees}</dd>
      </div>
    </dl>
  );
}

function AppointmentChip({
  appt,
  flash,
  onChange,
}: {
  appt: StaffAppointment;
  flash: boolean;
  onChange: (a: StaffAppointment) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [askCancel, setAskCancel] = useState(false);
  const act = async (action: string) => {
    setBusy(true);
    setError(null);
    try {
      onChange(
        await api<StaffAppointment>(`/reception/appointments/${appt.id}/${action}`, {
          method: 'POST',
          retry: true,
          auth: true,
        }),
      );
      setAskCancel(false);
    } catch (e) {
      setError((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };
  const upcoming = appt.status === 'booked' || appt.status === 'confirmed';
  return (
    <div className={`chip chip--${appt.status}${flash ? ' chip--flash' : ''}`}>
      <p className="chip__name">
        {appt.patientName}
        {appt.source === 'phone' && <span className="tag">Phone</span>}
      </p>
      <p className="chip__meta">
        <span>{appt.patientPhone.replace('+91', '')}</span>
        <span className={`pill pill--${appt.status}`}>{STATUS_LABEL[appt.status]}</span>
      </p>
      {appt.visitReason && <p className="chip__reason">{appt.visitReason}</p>}
      <div className="chip__actions">
        {upcoming && (
          <button disabled={busy} onClick={() => act('check_in')}>
            Check in
          </button>
        )}
        {appt.status === 'checked_in' && (
          <button disabled={busy} onClick={() => act('call_in')}>
            Call in
          </button>
        )}
        {(appt.status === 'checked_in' || appt.status === 'in_consultation') && (
          <button disabled={busy} onClick={() => act('complete')}>
            Done
          </button>
        )}
        {upcoming && (
          <button disabled={busy} onClick={() => act('no_show')}>
            No-show
          </button>
        )}
        {upcoming && !askCancel && (
          <button disabled={busy} onClick={() => setAskCancel(true)}>
            Cancel
          </button>
        )}
        {upcoming && askCancel && (
          <>
            <button className="danger" disabled={busy} onClick={() => act('cancel')}>
              Cancel and tell patient
            </button>
            <button disabled={busy} onClick={() => setAskCancel(false)}>
              Keep
            </button>
          </>
        )}
      </div>
      {error && (
        <p className="chip__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The doctor's overbooking choice for one slot. Cannot go below the seats already taken. */
function SeatsControl({ slot }: { slot: BoardSlot }) {
  const [error, setError] = useState(false);
  const set = (capacity: number) => {
    setError(false);
    // The board updates from the slot.updated event.
    api(`/reception/slots/${slot.id}/capacity`, {
      method: 'PUT',
      body: { capacity },
      auth: true,
    }).catch(() => setError(true));
  };
  return (
    <label className="seats small">
      <span className="visually-hidden">Seats</span>
      <select
        value={slot.capacity}
        onChange={(e) => set(Number(e.target.value))}
        aria-invalid={error}
      >
        {[1, 2, 3, 4].map((n) => (
          <option key={n} value={n} disabled={n < slot.bookedCount}>
            {n} {n === 1 ? 'seat' : 'seats'}
          </option>
        ))}
      </select>
    </label>
  );
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Weekly hours and leave for one doctor. Slots follow automatically. */
function HoursAndLeave({ doctor, onClose }: { doctor: Doctor; onClose: () => void }) {
  const [rules, setRules] = useState<ScheduleRule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [affected, setAffected] = useState<StaffAppointment[] | null>(null);

  useEffect(() => {
    api<{ rules: ScheduleRule[] }>(`/reception/doctors/${doctor.id}/schedule`, { auth: true })
      .then((r) => setRules(r.rules))
      .catch((e: ApiError) => setError(e.message));
  }, [doctor.id]);

  const update = (i: number, patch: Partial<ScheduleRule>) =>
    setRules((rs) => rs && rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  async function saveHours() {
    setError(null);
    setSaved(false);
    try {
      const r = await api<{ rules: ScheduleRule[] }>(`/reception/doctors/${doctor.id}/schedule`, {
        method: 'PUT',
        body: { rules },
        auth: true,
      });
      setRules(r.rules);
      setSaved(true);
    } catch (e) {
      setError((e as ApiError).message);
    }
  }

  async function addLeave(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setError(null);
    try {
      const r = await api<{ affected: StaffAppointment[] }>(
        `/reception/doctors/${doctor.id}/leave`,
        {
          method: 'POST',
          body: { startsOn: form.get('startsOn'), endsOn: form.get('endsOn') },
          auth: true,
        },
      );
      setAffected(r.affected);
    } catch (err) {
      setError((err as ApiError).message);
    }
  }

  return (
    <div
      className="sheet"
      role="dialog"
      aria-modal="true"
      aria-label={`Hours and leave for ${doctor.name}`}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="sheet__panel sheet__panel--wide">
        <h2>{doctor.name}</h2>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <h3>Leave</h3>
        <p className="muted small">
          Closes the doctor's slots on these days so nobody new can book them.
        </p>
        <form className="leave-form" onSubmit={addLeave}>
          <label>
            From
            <input type="date" name="startsOn" required min={isoDate(0)} />
          </label>
          <label>
            To
            <input type="date" name="endsOn" required min={isoDate(0)} />
          </label>
          <button className="btn btn--primary">Add leave</button>
        </form>
        {affected && affected.length === 0 && (
          <p className="lead">Leave added. No patients were booked on those days.</p>
        )}
        {affected && affected.length > 0 && (
          <div className="notice">
            <p>
              Leave added. {affected.length} {affected.length === 1 ? 'patient is' : 'patients are'}{' '}
              still booked on those days. Call them, or cancel from the board (they get a message).
            </p>
            <ul>
              {affected.map((a) => (
                <li key={a.id}>
                  {a.patientName}, {a.patientPhone.replace('+91', '')}, {formatTime(a.startsAt)} on{' '}
                  {formatDay(a.startsAt)}
                </li>
              ))}
            </ul>
          </div>
        )}

        <h3>Weekly hours</h3>
        {!rules && !error && <p className="muted">Loading…</p>}
        {rules && (
          <>
            <table className="hours">
              <thead>
                <tr>
                  <th>Day</th>
                  <th>From</th>
                  <th>To</th>
                  <th>Slot</th>
                  <th>Seats</th>
                  <th>
                    <span className="visually-hidden">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rules.map((r, i) => (
                  <tr key={i}>
                    <td>
                      <select
                        aria-label="Day"
                        value={r.weekday}
                        onChange={(e) => update(i, { weekday: Number(e.target.value) })}
                      >
                        {WEEKDAYS.map((d, k) => (
                          <option key={d} value={k + 1}>
                            {d}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        aria-label="From"
                        type="time"
                        value={r.startTime}
                        onChange={(e) => update(i, { startTime: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label="To"
                        type="time"
                        value={r.endTime}
                        onChange={(e) => update(i, { endTime: e.target.value })}
                      />
                    </td>
                    <td>
                      <select
                        aria-label="Slot length"
                        value={r.slotMinutes}
                        onChange={(e) => update(i, { slotMinutes: Number(e.target.value) })}
                      >
                        {[10, 15, 20, 30].map((m) => (
                          <option key={m} value={m}>
                            {m} min
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <select
                        aria-label="Seats per slot"
                        value={r.capacity}
                        onChange={(e) => update(i, { capacity: Number(e.target.value) })}
                      >
                        {[1, 2, 3, 4].map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <button
                        className="linklike"
                        onClick={() => setRules(rules.filter((_, j) => j !== i))}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="actions">
              <button
                className="btn btn--quiet"
                onClick={() =>
                  setRules([
                    ...rules,
                    {
                      weekday: 1,
                      startTime: '09:00',
                      endTime: '13:00',
                      slotMinutes: 15,
                      capacity: 1,
                    },
                  ])
                }
              >
                Add hours
              </button>
              <button className="btn btn--primary" onClick={saveHours}>
                Save hours
              </button>
            </div>
            {saved && (
              <p className="lead" role="status">
                Saved. Empty slots outside these hours are closed; slots with patients are kept.
              </p>
            )}
          </>
        )}
        <div className="actions">
          <button className="btn btn--quiet" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function RunningLate({ doctor }: { doctor: Doctor }) {
  const [value, setValue] = useState(doctor.runningLateMinutes);
  const [failed, setFailed] = useState(false);
  useEffect(() => setValue(doctor.runningLateMinutes), [doctor.runningLateMinutes]);
  const set = (minutes: number) => {
    setValue(minutes);
    setFailed(false);
    api(`/reception/doctors/${doctor.id}/running-late`, {
      method: 'PUT',
      body: { minutes },
      retry: true,
      auth: true,
    }).catch(() => {
      setValue(doctor.runningLateMinutes);
      setFailed(true);
    });
  };
  return (
    <label className="late small">
      Running late{failed && <span className="error"> (not saved, try again)</span>}
      <select value={value} onChange={(e) => set(Number(e.target.value))}>
        {[0, 10, 20, 30, 45, 60, 90].map((m) => (
          <option key={m} value={m}>
            {m === 0 ? 'On time' : `${m} min`}
          </option>
        ))}
      </select>
    </label>
  );
}

function PhoneBooking({
  slot,
  doctor,
  onClose,
  onBooked,
}: {
  slot: BoardSlot;
  doctor: Doctor;
  onClose: () => void;
  onBooked: (a: StaffAppointment) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentLink, setSentLink] = useState<string | null>(null);
  const key = useRef(newIdempotencyKey());
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ appointment: StaffAppointment; manageUrl: string }>(
        '/reception/bookings',
        {
          method: 'POST',
          body: {
            slotId: slot.id,
            name: form.get('name'),
            phone: form.get('phone'),
            reason: (form.get('reason') as string) || undefined,
          },
          idempotencyKey: key.current,
          retry: true,
          auth: true,
        },
      );
      onBooked(res.appointment);
      setSentLink(res.manageUrl);
    } catch (err) {
      const e = err as ApiError;
      setError(
        e.code === 'SLOT_FULL'
          ? 'That slot was just taken.'
          : e.code === 'VALIDATION_FAILED'
            ? 'Check the name and the 10 digit mobile number.'
            : e.message,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="sheet"
      role="dialog"
      aria-modal="true"
      aria-label="Phone booking"
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="sheet__panel">
        <h2>Phone booking</h2>
        <p className="muted">
          {doctor.name}, {formatTime(slot.startsAt)} on {formatDay(slot.startsAt)}
        </p>
        {sentLink ? (
          <>
            <p className="lead">
              Booked. The patient has been sent their confirm/cancel link by WhatsApp.
            </p>
            <p className="small muted">
              Messaging is mocked in this build. The link they would get:
            </p>
            <p className="link-box">
              <a href={sentLink} target="_blank" rel="noreferrer">
                {sentLink}
              </a>
            </p>
            <button className="btn btn--primary" onClick={onClose}>
              Close
            </button>
          </>
        ) : (
          <form onSubmit={submit}>
            <label>
              Patient name
              <input ref={first} name="name" required maxLength={80} />
            </label>
            <label>
              Mobile number
              <input name="phone" required inputMode="tel" placeholder="98123 45678" />
            </label>
            <label>
              Reason for visit{' '}
              <span className="muted">(staff only, never sent to the patient)</span>
              <textarea name="reason" rows={2} maxLength={500} />
            </label>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <div className="actions">
              <button className="btn btn--primary" disabled={busy}>
                {busy ? 'Booking…' : 'Book and send link'}
              </button>
              <button type="button" className="btn btn--quiet" onClick={onClose}>
                Close
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
