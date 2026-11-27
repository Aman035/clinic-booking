import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, newIdempotencyKey, type Clinic, type Doctor, type Slot } from '../api';
import { TokenSlip } from '../components/TokenSlip';
import { dayChip, formatTime } from '../format';

interface Booked {
  startsAt: string;
  manageUrl: string;
  linkToken: string;
}

const DAYS = Array.from({ length: 7 }, (_, i) => dayChip(i));

/**
 * Patient self-booking on one screen: clinic, doctor, day, time, then name and phone.
 * No account. The booking is the confirmation; the link to cancel is shown here and sent by
 * WhatsApp/SMS. `clinicId`/`doctorId` pre-select a doctor (from "Book another time").
 */
export function BookPage({ clinicId, doctorId }: { clinicId?: string; doctorId?: string } = {}) {
  const [clinics, setClinics] = useState<Clinic[] | null>(null);
  const [clinic, setClinic] = useState<Clinic | null>(null);
  const [doctors, setDoctors] = useState<Doctor[] | null>(null);
  const [doctor, setDoctor] = useState<Doctor | null>(null);
  const [day, setDay] = useState(DAYS[0]!.iso);
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [slot, setSlot] = useState<Slot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [booked, setBooked] = useState<Booked | null>(null);

  useEffect(() => {
    api<Clinic[]>('/clinics')
      .then((list) => {
        setClinics(list);
        const preset = list.find((c) => c.id === clinicId);
        if (preset) setClinic(preset);
      })
      .catch((e: ApiError) => setError(e.message));
  }, []);

  useEffect(() => {
    if (!clinic) return;
    setDoctors(null);
    api<Doctor[]>(`/clinics/${clinic.id}/doctors`)
      .then((list) => {
        setDoctors(list);
        const preset = list.find((d) => d.id === doctorId);
        if (preset) setDoctor(preset);
      })
      .catch((e: ApiError) => setError(e.message));
  }, [clinic]);

  const loadSlots = () => {
    if (!doctor) return;
    setSlots(null);
    api<Slot[]>(`/doctors/${doctor.id}/slots?date=${day}`)
      .then(setSlots)
      .catch((e: ApiError) => setError(e.message));
  };
  useEffect(loadSlots, [doctor, day]);

  if (booked && clinic && doctor) {
    return (
      <main className="page">
        <h1>You're booked</h1>
        <TokenSlip startsAt={booked.startsAt} doctor={doctor} clinic={clinic} status="booked" />
        <p className="lead">
          Your booking is confirmed and we've sent the details to your phone on WhatsApp. If you
          can't make it, use the link in that message to cancel or pick another time.
        </p>
        <div className="actions">
          <a className="btn btn--primary" href={`#/a/${booked.linkToken}`}>
            Open my appointment
          </a>
        </div>
      </main>
    );
  }

  return (
    <main className="page">
      <h1>Book a doctor</h1>
      <p className="muted intro">
        No account needed. You'll get the details on WhatsApp, with a link to cancel if plans
        change.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <fieldset className="step">
        <legend>
          <span className="step__num">1</span>
          Clinic
        </legend>
        {!clinics && !error && <p className="muted">Loading clinics…</p>}
        <div className="choices">
          {clinics?.map((c) => (
            <button
              key={c.id}
              className="choice"
              aria-pressed={clinic?.id === c.id}
              onClick={() => {
                setClinic(c);
                setDoctor(null);
                setSlot(null);
              }}
            >
              {c.name}
              <span>{c.address}</span>
            </button>
          ))}
        </div>
      </fieldset>

      {clinic && (
        <fieldset className="step">
          <legend>
            <span className="step__num">2</span>
            Doctor
          </legend>
          {!doctors && <p className="muted">Loading doctors…</p>}
          <div className="choices">
            {doctors?.map((d) => (
              <button
                key={d.id}
                className="choice"
                aria-pressed={doctor?.id === d.id}
                onClick={() => {
                  setDoctor(d);
                  setSlot(null);
                }}
              >
                {d.name}
                <span>{d.specialty}</span>
              </button>
            ))}
          </div>
        </fieldset>
      )}

      {doctor && (
        <fieldset className="step">
          <legend>
            <span className="step__num">3</span>
            Day and time
          </legend>
          <div className="days" role="group" aria-label="Day">
            {DAYS.map((d) => (
              <button
                key={d.iso}
                className="day"
                aria-pressed={day === d.iso}
                onClick={() => {
                  setDay(d.iso);
                  setSlot(null);
                }}
              >
                {d.label}
                <span>{d.sub}</span>
              </button>
            ))}
          </div>
          {notice && (
            <p className="error" role="alert">
              {notice}
            </p>
          )}
          {!slots && <p className="muted">Loading times…</p>}
          {slots?.length === 0 && <JoinWaitlist doctor={doctor} day={day} />}
          <div className="times" role="group" aria-label="Time">
            {slots?.map((s) => (
              <button
                key={s.id}
                className="time"
                aria-pressed={slot?.id === s.id}
                onClick={() => {
                  setSlot(s);
                  setNotice(null);
                }}
              >
                {formatTime(s.startsAt)}
              </button>
            ))}
          </div>
        </fieldset>
      )}

      {slot && (
        <DetailsForm
          slot={slot}
          onBooked={setBooked}
          onSlotGone={(message) => {
            setNotice(message);
            setSlot(null);
            loadSlots();
          }}
        />
      )}
    </main>
  );
}

function DetailsForm({
  slot,
  onBooked,
  onSlotGone,
}: {
  slot: Slot;
  onBooked: (b: Booked) => void;
  onSlotGone: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per (slot, phone). If the response is lost and the patient taps again, the server
  // recognises the retry and returns the same booking. Fixing a typo in the number starts a new
  // booking instead of replaying the old one.
  const key = useRef<{ for: string; value: string } | null>(null);
  const keyFor = (phone: string) => {
    const id = `${slot.id}|${phone.replace(/\D/g, '')}`;
    if (key.current?.for !== id) key.current = { for: id, value: newIdempotencyKey() };
    return key.current.value;
  };

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const res = await api<Booked>('/bookings', {
        method: 'POST',
        body: { slotId: slot.id, name: form.get('name'), phone: form.get('phone') },
        idempotencyKey: keyFor(String(form.get('phone') ?? '')),
        retry: true,
      });
      onBooked(res);
    } catch (err) {
      const e = err as ApiError;
      if (e.code === 'SLOT_FULL' || e.code === 'SLOT_IN_PAST') {
        onSlotGone(`Someone just took ${formatTime(slot.startsAt)}. Pick another time.`);
      } else if (e.code === 'ALREADY_BOOKED') {
        setError('You already have this time booked. Check your WhatsApp for the link.');
      } else if (e.code === 'VALIDATION_FAILED') {
        setError('Check your name and enter a 10 digit mobile number.');
      } else {
        setError(e.message);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="step" onSubmit={submit}>
      <fieldset>
        <legend>
          <span className="step__num">4</span>
          Your details
        </legend>
        <label>
          Name
          <input name="name" required maxLength={80} autoComplete="name" />
        </label>
        <label>
          Mobile number
          <input
            name="phone"
            required
            inputMode="tel"
            autoComplete="tel"
            placeholder="98123 45678"
          />
        </label>
        <p className="muted small">
          We'll send your booking to this number on WhatsApp, or SMS if you don't use WhatsApp.
        </p>
      </fieldset>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button className="btn btn--primary btn--wide" disabled={busy}>
        {busy ? 'Booking…' : `Book ${formatTime(slot.startsAt)}`}
      </button>
    </form>
  );
}

/** Shown when a day is full. A freed seat is offered to the first people waiting, by message. */
function JoinWaitlist({ doctor, day }: { doctor: Doctor; day: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [position, setPosition] = useState<number | null>(null);
  useEffect(() => setPosition(null), [doctor.id, day]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ position: number }>('/waitlist', {
        method: 'POST',
        body: { doctorId: doctor.id, date: day, name: form.get('name'), phone: form.get('phone') },
        retry: true, // joining twice is harmless
      });
      setPosition(res.position);
    } catch (err) {
      const e = err as ApiError;
      setError(
        e.code === 'VALIDATION_FAILED'
          ? 'Check your name and enter a 10 digit mobile number.'
          : e.message,
      );
    } finally {
      setBusy(false);
    }
  }

  if (position !== null) {
    return (
      <p className="notice" role="status">
        You're number {position} on the waitlist. If a time opens with {doctor.name} that day, we'll
        send you a WhatsApp message with a link to book it.
      </p>
    );
  }
  return (
    <form className="waitlist" onSubmit={submit}>
      <p>No free times on this day. Join the waitlist and we'll message you if one opens up.</p>
      <label>
        Name
        <input name="name" required maxLength={80} autoComplete="name" />
      </label>
      <label>
        Mobile number
        <input name="phone" required inputMode="tel" autoComplete="tel" placeholder="98123 45678" />
      </label>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button className="btn btn--primary btn--wide" disabled={busy}>
        {busy ? 'Joining…' : 'Join the waitlist'}
      </button>
    </form>
  );
}
