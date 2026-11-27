import { describe, expect, it } from 'vitest';
import { issueStreamTicket, verifyStreamTicket } from '../../src/modules/auth/auth.service.js';

const secret = 'test-secret-at-least-16';
const clinic = '7a1c0000-0000-4000-8000-000000000001';
const session = 'ab'.repeat(32);

describe('stream tickets', () => {
  it('verifies for the clinic it was issued for', () => {
    expect(verifyStreamTicket(secret, issueStreamTicket(secret, clinic, session), clinic)).toBe(session);
  });

  it('expires after a minute', () => {
    const t = issueStreamTicket(secret, clinic, session, 0);
    expect(verifyStreamTicket(secret, t, clinic, 59_000)).toBe(session);
    expect(verifyStreamTicket(secret, t, clinic, 61_000)).toBeNull();
  });

  it('cannot be moved to another clinic or forged', () => {
    const t = issueStreamTicket(secret, clinic, session);
    expect(verifyStreamTicket(secret, t, '7a1c0000-0000-4000-8000-000000000002')).toBeNull();
    expect(verifyStreamTicket('another-secret-of-16+', t, clinic)).toBeNull();
  });
});
