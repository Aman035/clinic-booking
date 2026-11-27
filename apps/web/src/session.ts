/**
 * Staff session, kept in localStorage: a reception screen stays open all day and should survive a
 * page refresh. Patients never have a session.
 */
export interface StaffSession {
  token: string;
  staff: { staffId: string; clinicId: string; name: string };
  clinicName: string;
  expiresAt: string;
}

const KEY = 'clinic.staffSession';
const listeners = new Set<() => void>();

export function getSession(): StaffSession | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as StaffSession | null;
    return s && new Date(s.expiresAt) > new Date() ? s : null;
  } catch {
    return null;
  }
}

export function setSession(s: StaffSession | null): void {
  if (s) localStorage.setItem(KEY, JSON.stringify(s));
  else localStorage.removeItem(KEY);
  listeners.forEach((l) => l());
}

export function onSessionChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
