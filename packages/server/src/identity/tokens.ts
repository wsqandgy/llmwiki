import { createHash, randomBytes } from 'node:crypto';

export const TOKEN_PREFIX = 'lwk_';

const TOKEN_BYTES = 32;
// 32 random bytes are 43 base64url characters; there is no padding.
const TOKEN_PATTERN = /^lwk_[A-Za-z0-9_-]{43}$/;

export interface NewToken {
  /** The plaintext. Handed to the caller once and never stored. */
  token: string;
  /** What `credentials.token_hash` holds. */
  hash: string;
}

/**
 * A plain SHA-256 is enough here: the token is 256 random bits, so there is nothing to
 * brute-force and no need for a slow password hash on every request.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateToken(): NewToken {
  const token = TOKEN_PREFIX + randomBytes(TOKEN_BYTES).toString('base64url');
  return { token, hash: hashToken(token) };
}

export function isWellFormedToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}
