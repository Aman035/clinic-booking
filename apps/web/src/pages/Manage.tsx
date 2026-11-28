import { useEffect, useState } from 'react';
import { api, ApiError, type PatientView } from '../api';
import { TokenSlip } from '../components/TokenSlip';

type Load =
  | { state: 'loading' }
  | { state: 'error'; error: ApiError }
  | { state: 'ready'; view: PatientView };

/** Opened from the WhatsApp/SMS link. No login: the link itself is the credential. */
export function ManagePage({ token }: { token: string }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [busy, setBusy] = useState(false);
  const [askCancel, setAskCancel] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    api<PatientView>(`/links/${token}`)
      .then((view) => setLoad({ state: 'ready', view }))
      .catch((error: ApiError) => setLoad({ state: 'error', error }));
  }, [token]);

  async function cancel() {
    setBusy(true);
    setActionError(null);
    try {
      // Cancel is idempotent on the server, so retrying on a flaky network is safe.
      const view = await api<PatientView>(`/links/${token}/cancel`, {
        method: 'POST',
        retry: true,
      });
      setLoad({ state: 'ready', view });
      setAskCancel(false);
    } catch (err) {
      setActionError((err as ApiError).message);
      // The appointment may have changed underneath us (e.g. the clinic cancelled). Show the truth.
      api<PatientView>(`/links/${token}`)
        .then((view) => setLoad({ state: 'ready', view }))
        .catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  if (load.state === 'loading')
    return (
      <main className="page">
        <p className="muted">Loading your appointment…</p>
      </main>
    );

  if (load.state === 'error') {
    const expired = load.error.code === 'LINK_EXPIRED';
    return (
      <main className="page">
        <h1>
          {expired
            ? 'This link has expired'
            : load.error.code === 'NETWORK'
              ? 'No connection'
              : 'This link does not work'}
        </h1>
        <p>
          {expired
            ? 'Links stop working a day after the appointment. Call the clinic if you need help.'
            : load.error.code === 'NETWORK'
              ? load.error.message
              : 'Check that you opened the full link from your message, or call the clinic.'}
        </p>
        <div className="actions">
          {load.error.code === 'NETWORK' ? (
            <button className="btn" onClick={() => location.reload()}>
              Try again
            </button>
          ) : (
            <a className="btn btn--primary" href="#/">
              Book an appointment
            </a>
          )}
        </div>
      </main>
    );
  }

  const { view } = load;
  return (
    <main className="page">
      <h1>
        {view.status === 'booked'
          ? "You're booked"
          : view.status === 'cancelled'
            ? 'Appointment cancelled'
            : 'Your appointment'}
      </h1>
      <TokenSlip
        startsAt={view.startsAt}
        timezone={view.timezone}
        doctor={view.doctor}
        clinic={view.clinic}
        status={view.status}
      />

      {view.doctor.runningLateMinutes > 0 && view.status !== 'cancelled' && (
        <p className="notice" role="status">
          {view.doctor.name} is running about {view.doctor.runningLateMinutes} minutes late today.
          You can come in a little later.
        </p>
      )}

      {view.status === 'booked' && (
        <p className="lead">
          The details are on your WhatsApp too. If you can't make it, cancel here so someone else
          can have the slot.
        </p>
      )}
      {view.status === 'cancelled' && (
        <p className="lead">This appointment is cancelled. The slot has gone back to the clinic.</p>
      )}

      {actionError && (
        <p className="error" role="alert">
          {actionError}
        </p>
      )}

      <div className="actions">
        {view.status === 'cancelled' && (
          <a className="btn btn--primary" href={`#/book/${view.clinic.id}/${view.doctor.id}`}>
            Book another time
          </a>
        )}
        {view.canCancel && !askCancel && (
          <button className="btn btn--quiet" disabled={busy} onClick={() => setAskCancel(true)}>
            Cancel appointment
          </button>
        )}
        {askCancel && (
          <div className="confirm-box">
            <p>Cancel this appointment? Someone else will be able to book the slot.</p>
            <button className="btn btn--danger" disabled={busy} onClick={cancel}>
              {busy ? 'Cancelling…' : 'Yes, cancel it'}
            </button>
            <button className="btn btn--quiet" disabled={busy} onClick={() => setAskCancel(false)}>
              Keep it
            </button>
          </div>
        )}
      </div>
    </main>
  );
}
