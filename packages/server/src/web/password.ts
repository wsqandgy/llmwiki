/**
 * The administrator's password for the web interface.
 *
 * There is none until the server's owner sets one from the machine itself, and until then
 * nobody can sign in as administrator over the network. It is stored as a scrypt hash in
 * `meta`; the plain text is never written anywhere.
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';

const META_KEY = 'web_admin_password';
export const PASSWORD_MIN_CHARS = 12;
export const PASSWORD_MAX_CHARS = 200;

// N = 2^15, r = 8, p = 1: about 32 MiB and a few dozen milliseconds per attempt.
const COST = { N: 32768, r: 8, p: 1 } as const;
const KEY_BYTES = 32;

function derive(password: string, salt: Buffer, cost: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Off the event loop: a sign-in attempt must not stall every other request.
    scrypt(password.normalize('NFKC'), salt, KEY_BYTES, { ...cost, maxmem: 128 * 1024 * 1024 }, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

export function assertAcceptablePassword(password: unknown): asserts password is string {
  if (typeof password !== 'string') throw new ApiError('invalid_request', '"password" must be a string');
  const length = Array.from(password).length;
  if (length < PASSWORD_MIN_CHARS || length > PASSWORD_MAX_CHARS) {
    throw new ApiError('invalid_request', `The password must be ${PASSWORD_MIN_CHARS} to ${PASSWORD_MAX_CHARS} characters long`);
  }
  if (/[\u0000-\u001f\u007f]/.test(password)) throw new ApiError('invalid_request', 'The password must not contain control characters or line breaks');
}

/** A password nobody has to think up: 120 random bits, in letters and digits that survive being retyped. */
export function generatePassword(): string {
  return randomBytes(15).toString('base64url');
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

// Compared against when no password is set, so that an attempt costs the same either way.
const DECOY = hashPassword(randomBytes(24).toString('base64url'));

async function matches(stored: string, password: string): Promise<boolean> {
  const [scheme, n, r, p, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || salt === undefined || key === undefined) return false;
  const expected = Buffer.from(key, 'base64url');
  const actual = await derive(password, Buffer.from(salt, 'base64url'), { N: Number(n), r: Number(r), p: Number(p) });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function hasAdminPassword(db: Db): boolean {
  return db.get('SELECT 1 FROM meta WHERE key = ?', [META_KEY]) !== undefined;
}

/** True only for the password that is set. Takes as long when none is set, or when it is wrong. */
export async function verifyAdminPassword(db: Db, password: string): Promise<boolean> {
  const stored = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', [META_KEY])?.value;
  if (stored === undefined) {
    await matches(await DECOY, password);
    return false;
  }
  return matches(stored, password);
}

/** Stores the hash. Inside a write transaction of the caller's, together with the audit record. */
export function storeAdminPasswordHash(db: Db, hash: string): void {
  db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [META_KEY, hash]);
}

/** Removes the password: nobody can sign in as administrator until a new one is set. */
export function clearAdminPassword(db: Db): boolean {
  return db.run('DELETE FROM meta WHERE key = ?', [META_KEY]).changes > 0;
}
