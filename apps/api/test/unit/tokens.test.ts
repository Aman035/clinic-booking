import { describe, expect, it } from 'vitest';
import { deriveLinkToken, hashToken, isWellFormedToken } from '../../src/lib/tokens.js';

describe('link tokens', () => {
  const secret = 'test-secret-at-least-16';
  const linkId = '3f0a7c2e-5d1b-4a8e-9c6f-1b2d3e4f5a6b';

  it('is deterministic for the same secret and link id', () => {
    expect(deriveLinkToken(secret, linkId)).toBe(deriveLinkToken(secret, linkId));
  });

  it('changes when the secret rotates', () => {
    expect(deriveLinkToken(secret, linkId)).not.toBe(deriveLinkToken(`${secret}-rotated`, linkId));
  });

  it('is short, URL safe and carries no identifier', () => {
    const token = deriveLinkToken(secret, linkId);
    expect(token).toHaveLength(22);
    expect(isWellFormedToken(token)).toBe(true);
    expect(token).not.toContain(linkId.slice(0, 8));
  });

  it('rejects malformed tokens before touching the database', () => {
    expect(isWellFormedToken('short')).toBe(false);
    expect(isWellFormedToken('a'.repeat(21) + '/')).toBe(false);
  });

  it('stores a 32 byte hash, not the token', () => {
    expect(hashToken('abc')).toHaveLength(32);
  });
});
