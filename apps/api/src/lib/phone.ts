/**
 * Normalises an Indian mobile number to E.164 (+91XXXXXXXXXX).
 * Accepts "98123 45678", "+91 98123-45678", "09812345678". Returns null if it is not a valid
 * Indian mobile number (10 digits starting 6-9).
 */
export function normaliseIndianMobile(input: string): string | null {
  let digits = input.replace(/[\s()-]/g, '');
  if (digits.startsWith('+91')) digits = digits.slice(3);
  else if (digits.startsWith('91') && digits.length === 12) digits = digits.slice(2);
  else if (digits.startsWith('0') && digits.length === 11) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

/** "+919812345678" -> "+91 98XXXXX678". Used in logs and anywhere a full number is not needed. */
export function maskPhone(e164: string): string {
  return `${e164.slice(0, 3)} ${e164.slice(3, 5)}XXXXX${e164.slice(-3)}`;
}
