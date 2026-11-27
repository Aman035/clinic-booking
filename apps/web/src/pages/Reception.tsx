import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  api,
  API_URL,
  ApiError,
  newIdempotencyKey,
  type Board,
  type BoardSlot,
  type Doctor,
  type StaffAppointment,
} from '../api';
import { formatDay, formatTime, isoDate, STATUS_LABEL } from '../format';
import { getSession, onSessionChange, setSession, type StaffSession } from '../session';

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
    <main className="page">
      <h1>Reception sign-in</h1>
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
        markChanged(appointment.id);
      });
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
    <main className="board">
      <header className="board__head">
        <div>
          <p className="muted small">
            Signed in as {session.staff.name}.{' '}
            <button
              className="linklike"
              onClick={() => {
                void api('/auth/logout', { method: 'POST', auth: true }).catch(() => undefined);
                setSession(null);
              }}
            >
              Sign out
            </button>
          </p>
          <h1>{board.clinic.name}</h1>
          <p className="muted">{formatDay(`${date}T06:30:00Z`)}</p>
        </div>
        <div className="board__tools">
          <label className="small">
            Day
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
        </div>
      </header>

      <dl className="tally">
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
                  <RunningLate doctor={d} />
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
                    {slot &&
                      slot.bookedCount < slot.capacity &&
                      new Date(slot.startsAt).getTime() > now && (
                        <button className="add" onClick={() => setBooking({ slot, doctor })}>
                          Book
                          {slot.capacity > 1 ? ` (${slot.capacity - slot.bookedCount} left)` : ''}
                        </button>
                      )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {booking && (
        <PhoneBooking {...booking} onClose={() => setBooking(null)} onBooked={upsertAppointment} />
      )}
    </main>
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
        <span className="chip__status">{STATUS_LABEL[appt.status]}</span>
      </p>
      {appt.visitReason && <p className="chip__reason">{appt.visitReason}</p>}
      <div className="chip__actions">
        {upcoming && (
          <button disabled={busy} onClick={() => act('check_in')}>
            Check in
          </button>
        )}
        {appt.status === 'checked_in' && (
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
