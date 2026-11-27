import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { formatDay, formatTime } from '../format';
import { navigate } from '../router';

interface OfferView {
  state: 'open' | 'taken' | 'expired' | 'claimed';
  startsAt: string;
  timezone: string;
  clinic: { name: string; address: string };
  doctor: { name: string; specialty: string };
}

/** Opened from a waitlist message: "a time has opened, tap to book it". */
export function OfferPage({ token }: { token: string }) {
  const [view, setView] = useState<OfferView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<OfferView>(`/waitlist/offers/${token}`)
      .then(setView)
      .catch((e: ApiError) => setError(e.message));
  }, [token]);

  async function claim() {
    setBusy(true);
    setError(null);
    try {
      // Safe to retry: the server treats repeated claims of one offer as the same booking.
      const res = await api<{ linkToken: string }>(`/waitlist/offers/${token}/claim`, {
        method: 'POST',
        retry: true,
      });
      navigate(`/a/${res.linkToken}`);
    } catch (err) {
      const e = err as ApiError;
      if (e.code === 'SLOT_FULL') {
        setView((v) => v && { ...v, state: 'taken' });
      } else {
        setError(e.message);
      }
    } finally {
      setBusy(false);
    }
  }

  if (!view) {
    return (
      <main className="page">
        {error ? <h1>This link does not work</h1> : <p className="muted">Loading…</p>}
        {error && <p>{error}</p>}
      </main>
    );
  }

  return (
    <main className="page">
      <h1>
        {view.state === 'open'
          ? 'A time has opened'
          : view.state === 'taken'
            ? 'Someone else took this time'
            : view.state === 'claimed'
              ? 'Already booked'
              : 'This offer has ended'}
      </h1>
      <section className="offer" aria-label="Offered time">
        <p className="offer__time">{formatTime(view.startsAt, view.timezone)}</p>
        <p className="offer__day">{formatDay(view.startsAt, view.timezone)}</p>
        <p>
          <strong>{view.doctor.name}</strong>, {view.doctor.specialty}
          <br />
          {view.clinic.name}, {view.clinic.address}
        </p>
      </section>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {view.state === 'open' && (
        <>
          <p className="muted">It goes to whoever taps first.</p>
          <button className="btn btn--primary btn--wide" disabled={busy} onClick={claim}>
            {busy ? 'Booking…' : `Book ${formatTime(view.startsAt, view.timezone)}`}
          </button>
        </>
      )}
      {view.state === 'taken' && (
        <p className="lead">
          You're still on the waitlist. We'll message you if another time opens.
        </p>
      )}
      {view.state === 'claimed' && (
        <p className="lead">
          This offer has been used. Check your messages for the appointment link.
        </p>
      )}
      {view.state === 'expired' && (
        <p className="lead">You're still on the waitlist for other times that day.</p>
      )}
    </main>
  );
}
