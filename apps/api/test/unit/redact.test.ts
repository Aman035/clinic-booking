import { describe, expect, it } from 'vitest';
import { redactUrl } from '../../src/server.js';

describe('access log redaction', () => {
  it.each([
    ['/links/abcdefghijklmnopqrstuv/cancel', '/links/:token/cancel'],
    ['/waitlist/offers/abcdefghijklmnopqrstuv/claim', '/waitlist/offers/:token/claim'],
    ['/reception/stream?clinic=c1&ticket=a.b.c.d', '/reception/stream?clinic=c1&ticket=redacted'],
    ['/dev/inbox?phone=9812345678', '/dev/inbox?phone=redacted'],
    ['/doctors/d1/slots?date=2026-11-30', '/doctors/d1/slots?date=2026-11-30'],
  ])('%s', (url, expected) => {
    expect(redactUrl(url)).toBe(expected);
  });
});
