/**
 * Message bodies. Mirrors what would be registered as WhatsApp utility templates and SMS DLT
 * templates. Only clinic, doctor, time and the link. Never the patient's reason for the visit.
 */
export interface TemplateData {
  clinicName: string;
  doctorName: string;
  startsAt: Date;
  timezone: string;
  link: string;
}

function when(d: TemplateData): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: d.timezone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(d.startsAt);
}

export function bookingConfirmation(d: TemplateData): string {
  return `Your appointment with ${d.doctorName} at ${d.clinicName} is confirmed for ${when(d)}. To cancel or pick another time: ${d.link}`;
}

export function reminder(d: TemplateData): string {
  return `Reminder: ${d.doctorName} at ${d.clinicName}, ${when(d)}. Can't make it? Cancel or pick another time so someone else can have the slot: ${d.link}`;
}

export function cancellation(d: TemplateData): string {
  return `Sorry, ${d.clinicName} has had to cancel your appointment with ${d.doctorName} on ${when(d)}. Please call the clinic or book again to choose a new time.`;
}

export function waitlistOffer(d: TemplateData): string {
  return `A time has opened with ${d.doctorName} at ${d.clinicName}: ${when(d)}. Tap to book it before someone else does: ${d.link}`;
}
