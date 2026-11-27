import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';

interface Message {
  channel: 'whatsapp' | 'sms';
  body: string;
  at: string;
}

/**
 * Demo only. Messaging is mocked, so this shows what a patient's phone would have received:
 * confirmations, reminders, waitlist offers, clinic cancellations. Needs DEV_INBOX=true on the API.
 */
export default function InboxPage() {
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const phone = String(new FormData(e.currentTarget).get('phone') ?? '');
    setError(null);
    try {
      setMessages(await api<Message[]>(`/dev/inbox?phone=${encodeURIComponent(phone)}`));
    } catch (err) {
      const e = err as ApiError;
      setError(
        e.status === 404 ? 'The mock inbox is turned off on this server (DEV_INBOX).' : e.message,
      );
    }
  }

  return (
    <main className="page">
      <h1>Mock phone inbox</h1>
      <p className="muted">
        Messaging is mocked in this build. Enter a patient's number to see the WhatsApp/SMS messages
        they would have received, with working links.
      </p>
      <form onSubmit={submit} className="inbox-form">
        <label>
          Mobile number
          <input name="phone" required inputMode="tel" placeholder="98123 45678" />
        </label>
        <button className="btn btn--primary">Show messages</button>
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {messages?.length === 0 && (
        <p className="muted">No messages for this number yet. They go out within a few seconds.</p>
      )}
      <ol className="inbox">
        {messages?.map((m, i) => (
          <li key={i} className="bubble">
            <p className="small muted">
              {m.channel === 'whatsapp' ? 'WhatsApp' : 'SMS'},{' '}
              {new Date(m.at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}
            </p>
            <p>{linkify(m.body)}</p>
          </li>
        ))}
      </ol>
    </main>
  );
}

function linkify(text: string) {
  return text.split(/(https?:\/\/\S+)/g).map((part, i) =>
    part.startsWith('http') ? (
      <a key={i} href={part}>
        {part}
      </a>
    ) : (
      part
    ),
  );
}
