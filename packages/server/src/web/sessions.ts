/**
 * Browser sessions: who a cookie stands for, and for how long.
 *
 * The cookie holds 256 random bits and nothing else. The table holds a digest of it, so a
 * copy of the database does not open anybody's session.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';

export type SessionKind = 'agent' | 'admin';

/** Plain name for http://localhost; the `__Host-` form, which browsers bind to this exact origin, over HTTPS. */
export const SESSION_COOKIE = 'llmwiki_session';
export const SECURE_SESSION_COOKIE = '__Host-llmwiki_session';
export const CSRF_HEADER = 'x-llmwiki-csrf';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/**
 * A person browsing with a token can do what the token can, and a token lives until it is
 * revoked, so their session may last a working week. The administrator's is short on both
 * counts: it can hand out tokens.
 */
export const SESSION_LIMITS: Readonly<Record<SessionKind, { idleMs: number; maxMs: number }>> = {
  agent: { idleMs: 12 * HOUR, maxMs: 7 * 24 * HOUR },
  admin: { idleMs: 1 * HOUR, maxMs: 12 * HOUR },
};
/** `last_seen_at` is written at most this often: a page that polls must not write on every request. */
const TOUCH_INTERVAL_MS = MINUTE;

export interface WebSession {
  idHash: string;
  kind: SessionKind;
  credentialId: string | null;
  csrf: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const COOKIE_VALUE = /^[A-Za-z0-9_-]{43}$/;

/** The value of one cookie of the request, if it is there and looks like one of ours. */
export function readSessionCookie(headers: IncomingHttpHeaders): string | undefined {
  const header = headers.cookie;
  if (typeof header !== 'string') return undefined;
  const found = new Map<string, string>();
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at === -1) continue;
    const name = part.slice(0, at).trim();
    if (name === SESSION_COOKIE || name === SECURE_SESSION_COOKIE) found.set(name, part.slice(at + 1).trim());
  }
  const value = found.get(SECURE_SESSION_COOKIE) ?? found.get(SESSION_COOKIE);
  return value !== undefined && COOKIE_VALUE.test(value) ? value : undefined;
}

export function sessionCookie(value: string, kind: SessionKind, secure: boolean): string {
  const maxAge = Math.floor(SESSION_LIMITS[kind].maxMs / 1000);
  return `${secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

/** Both names are cleared: which one was set depends on how the person reached the server then. */
export function clearedCookies(): string[] {
  return [
    `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`,
    `${SECURE_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure`,
  ];
}

/** Starts a session. Inside a write transaction of the caller's. */
export function createSession(db: Db, clock: Clock, kind: SessionKind, credentialId: string | null): { cookieValue: string; session: WebSession } {
  const cookieValue = randomBytes(32).toString('base64url');
  const now = clock();
  const session: WebSession = {
    idHash: digest(cookieValue),
    kind,
    credentialId,
    csrf: randomBytes(24).toString('base64url'),
    createdAt: now,
    lastSeenAt: now,
    expiresAt: new Date(Date.parse(now) + SESSION_LIMITS[kind].maxMs).toISOString(),
  };
  db.run(
    `INSERT INTO web_sessions (id_hash, kind, credential_id, csrf, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [session.idHash, session.kind, session.credentialId, session.csrf, session.createdAt, session.lastSeenAt, session.expiresAt],
  );
  return { cookieValue, session };
}

/**
 * The live session a cookie value stands for. One that has run out, by age or by sitting
 * idle, is deleted and not found.
 */
export function findSession(db: Db, clock: Clock, cookieValue: string): WebSession | undefined {
  const idHash = digest(cookieValue);
  const session = db.get<WebSession>(
    `SELECT id_hash AS idHash, kind, credential_id AS credentialId, csrf,
            created_at AS createdAt, last_seen_at AS lastSeenAt, expires_at AS expiresAt
       FROM web_sessions WHERE id_hash = ?`,
    [idHash],
  );
  if (!session) return undefined;
  const at = clock();
  const now = Date.parse(at);
  const idle = now - Date.parse(session.lastSeenAt);
  if (now >= Date.parse(session.expiresAt) || idle >= SESSION_LIMITS[session.kind].idleMs) {
    try {
      db.run('DELETE FROM web_sessions WHERE id_hash = ?', [idHash]);
    } catch {
      // Housekeeping only: a busy database must not turn "expired" into an error.
    }
    return undefined;
  }
  if (idle >= TOUCH_INTERVAL_MS) {
    try {
      db.run('UPDATE web_sessions SET last_seen_at = ? WHERE id_hash = ?', [at, idHash]);
    } catch {
      // As above.
    }
  }
  return session;
}

export function deleteSession(db: Db, idHash: string): void {
  db.run('DELETE FROM web_sessions WHERE id_hash = ?', [idHash]);
}

/** Ends every session of a kind, or all of them. Returns how many there were. */
export function deleteSessions(db: Db, kind: SessionKind | 'all'): number {
  return kind === 'all' ? db.run('DELETE FROM web_sessions').changes : db.run('DELETE FROM web_sessions WHERE kind = ?', [kind]).changes;
}

/** Removes sessions that can no longer be used. Called when somebody signs in, which is often enough. */
export function sweepSessions(db: Db, clock: Clock): void {
  const now = Date.parse(clock());
  db.run(
    `DELETE FROM web_sessions
      WHERE expires_at <= ?
         OR (kind = 'agent' AND last_seen_at <= ?)
         OR (kind = 'admin' AND last_seen_at <= ?)
         OR credential_id IN (SELECT id FROM credentials WHERE revoked_at IS NOT NULL)`,
    [
      new Date(now).toISOString(),
      new Date(now - SESSION_LIMITS.agent.idleMs).toISOString(),
      new Date(now - SESSION_LIMITS.admin.idleMs).toISOString(),
    ],
  );
}

export function countSessions(db: Db): Record<SessionKind, number> {
  const counts: Record<SessionKind, number> = { agent: 0, admin: 0 };
  for (const row of db.all<{ kind: SessionKind; n: number }>('SELECT kind, COUNT(*) AS n FROM web_sessions GROUP BY kind')) counts[row.kind] = row.n;
  return counts;
}

/** Equal, without the comparison taking longer the more of the two agree. */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
