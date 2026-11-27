import { createHash, createHmac } from 'node:crypto';

/**
 * Patient link tokens.
 *
 * token = base64url(HMAC-SHA256(secret, linkId))[0..22]  (~128 bits)
 *
 * The token is opaque: it carries no appointment id, name or phone. The database stores only
 * sha256(token), and lookups go by that hash. Because the token is derived from the link id and a
 * server secret, the server can rebuild it when it needs to (idempotent replays, reminders)
 * without storing it. Rotating the secret invalidates every outstanding link.
 */
const TOKEN_LENGTH = 22;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function deriveLinkToken(secret: string, linkId: string): string {
  return createHmac('sha256', secret).update(linkId).digest('base64url').slice(0, TOKEN_LENGTH);
}

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export function isWellFormedToken(token: string): boolean {
  return TOKEN_PATTERN.test(token);
}
