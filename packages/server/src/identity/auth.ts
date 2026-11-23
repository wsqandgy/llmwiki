import type { IncomingHttpHeaders } from 'node:http';

import type { SpaceRole, SpaceSummary } from '@llmwiki/contracts';

import { systemClock, type Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import type { Handler, Reply, RequestContext } from '../http/listener.ts';
import { CSRF_HEADER, findSession, readSessionCookie, sameSecret, type WebSession } from '../web/sessions.ts';
import type { RateLimiter } from './rate-limit.ts';
import { hashToken, isWellFormedToken } from './tokens.ts';

/** The authenticated caller of one request. Never cached across requests. */
export interface Principal {
  agentId: string;
  agentName: string;
  ownerNote: string;
  credentialId: string;
  /**
   * The administrator, signed in to the web interface. Reads every space and writes none:
   * content is written by agents, and what the administrator changes goes through the
   * admin routes.
   */
  admin?: true;
  /** Present when the caller is a browser session and not a bearer of a token. */
  session?: WebSession;
}

/** Stands in for an agent id wherever the administrator's session is the caller. Never an agent's id: those start with `a_`. */
export const ADMIN_PRINCIPAL_ID = 'admin';

export interface SpaceAccess {
  spaceId: string;
  spaceName: string;
  role: SpaceRole;
}

export interface AuthDeps {
  db: Db;
  clock: Clock;
  /** Limits requests per credential. Omitted in tests that are not about limiting. */
  rateLimiter?: RateLimiter;
  /** Set when the web interface is on: a session cookie is then accepted where a token is. */
  web?: WebAccess;
}

export interface WebAccess {
  /** Take the caller's address and host from the headers a reverse proxy adds. */
  trustProxy: boolean;
}

export type AgentHandler = (context: RequestContext, principal: Principal) => Reply | Promise<Reply>;

export const LAST_USED_INTERVAL_MS = 60_000;

// When `last_used_at` was last written, per credential. Keyed by database so that two
// databases in one process (tests) never share state. Decisions are never cached here.
const lastUsedWrites = new WeakMap<Db, Map<string, number>>();

/** One message for every failure, so a caller cannot tell a revoked token from a mistyped one. */
function unauthenticated(): ApiError {
  return new ApiError('unauthenticated', 'A valid access token is required');
}

/** Same for a missing grant and a space that does not exist: existence is not revealed. */
function noAccess(): ApiError {
  return new ApiError('forbidden', 'You do not have access to this space');
}

function bearerToken(headers: IncomingHttpHeaders): string | undefined {
  const header = headers.authorization;
  if (typeof header !== 'string') return undefined;
  // The scheme name is case-insensitive (RFC 9110); everything else is exact.
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  const token = match?.[1];
  return token !== undefined && isWellFormedToken(token) ? token : undefined;
}

/**
 * Resolves `Authorization: Bearer <token>` to an agent. Reads the database every time,
 * so a revoked token stops working on the very next request.
 */
export function authenticate(db: Db, headers: IncomingHttpHeaders, clock: Clock = systemClock): Principal {
  const token = bearerToken(headers);
  if (token === undefined) throw unauthenticated();

  const row = db.get<Principal & { revokedAt: string | null; lastUsedAt: string | null }>(
    `SELECT c.id AS credentialId, c.revoked_at AS revokedAt, c.last_used_at AS lastUsedAt,
            a.id AS agentId, a.name AS agentName, a.owner_note AS ownerNote
       FROM credentials c JOIN agents a ON a.id = c.agent_id
      WHERE c.token_hash = ?`,
    [hashToken(token)],
  );
  if (!row || row.revokedAt !== null) throw unauthenticated();

  touchLastUsed(db, row.credentialId, row.lastUsedAt, clock);
  return {
    agentId: row.agentId,
    agentName: row.agentName,
    ownerNote: row.ownerNote,
    credentialId: row.credentialId,
  };
}

function touchLastUsed(db: Db, credentialId: string, stored: string | null, clock: Clock): void {
  let writes = lastUsedWrites.get(db);
  if (!writes) {
    writes = new Map();
    lastUsedWrites.set(db, writes);
  }
  const at = clock();
  const now = Date.parse(at);
  // After a restart the map is empty, so fall back to what the row says.
  const last = writes.get(credentialId) ?? (stored === null ? Number.NaN : Date.parse(stored));
  if (Math.abs(now - last) < LAST_USED_INTERVAL_MS) return;
  writes.set(credentialId, now);
  try {
    db.run('UPDATE credentials SET last_used_at = ? WHERE id = ?', [at, credentialId]);
  } catch {
    // Bookkeeping only: a busy database must not turn a valid request into a failure.
  }
}

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * True when the request comes from a page of this server: its `Origin` names the host the
 * request was sent to. Behind a reverse proxy that host may arrive in `X-Forwarded-Host`.
 */
export function isSameOrigin(headers: IncomingHttpHeaders, web: WebAccess): boolean {
  const origin = header(headers, 'origin');
  if (origin === undefined) return false;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const own = [header(headers, 'host'), web.trustProxy ? header(headers, 'x-forwarded-host') : undefined];
  return own.some((name) => name !== undefined && name.toLowerCase() === host);
}

/**
 * Resolves the session cookie of a request to its principal.
 *
 * A cookie is sent by the browser whether or not the page that made the request is ours, so
 * a session is only good for a request that could not have come from elsewhere: any request
 * that changes something must carry the session's own token in a header and name this
 * server as its origin, and nothing is served to a page of another site at all.
 */
function authenticateSession(deps: AuthDeps, web: WebAccess, context: RequestContext): Principal {
  const cookie = readSessionCookie(context.headers);
  const session = cookie === undefined ? undefined : findSession(deps.db, deps.clock, cookie);
  if (!session) throw unauthenticated();

  const fetchSite = header(context.headers, 'sec-fetch-site');
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw new ApiError('forbidden', 'This request came from another site');
  }
  if (!SAFE_METHODS.has(context.method)) {
    const token = header(context.headers, CSRF_HEADER);
    if (token === undefined || !sameSecret(token, session.csrf) || !isSameOrigin(context.headers, web)) {
      throw new ApiError('forbidden', 'This request did not come from the page that is signed in. Reload the page and try again.');
    }
  }

  if (session.kind === 'admin') {
    return { agentId: ADMIN_PRINCIPAL_ID, agentName: 'administrator', ownerNote: '', credentialId: `session:${session.idHash.slice(0, 16)}`, admin: true, session };
  }
  const row = agentOfCredential(deps.db, session.credentialId!);
  if (!row) throw unauthenticated();
  return { ...row, session };
}

/** The agent behind a credential that is still valid. */
function agentOfCredential(db: Db, credentialId: string): Omit<Principal, 'admin' | 'session'> | undefined {
  const row = db.get<Omit<Principal, 'admin' | 'session'> & { revokedAt: string | null }>(
    `SELECT c.id AS credentialId, c.revoked_at AS revokedAt, a.id AS agentId, a.name AS agentName, a.owner_note AS ownerNote
       FROM credentials c JOIN agents a ON a.id = c.agent_id
      WHERE c.id = ?`,
    [credentialId],
  );
  if (!row || row.revokedAt !== null) return undefined;
  return { agentId: row.agentId, agentName: row.agentName, ownerNote: row.ownerNote, credentialId: row.credentialId };
}

/**
 * For write transactions that start after an awaited body read: the token may have been
 * revoked while the body was arriving. Synchronous, so it is safe inside `db.write`.
 */
export function assertPrincipalStillValid(db: Db, principal: Principal): void {
  if (principal.session) {
    // The session may have been ended, by signing out elsewhere or by the administrator.
    if (!db.get('SELECT 1 FROM web_sessions WHERE id_hash = ?', [principal.session.idHash])) throw unauthenticated();
    if (principal.admin) return;
  }
  const row = db.get<{ revokedAt: string | null }>(
    'SELECT revoked_at AS revokedAt FROM credentials WHERE id = ? AND agent_id = ?',
    [principal.credentialId, principal.agentId],
  );
  if (!row || row.revokedAt !== null) throw unauthenticated();
}

/** Checks the caller's grant in one space. Looked up on every call; `write` satisfies `read`. */
export function requireSpaceRole(db: Db, principal: Principal, spaceId: string, needed: SpaceRole): SpaceAccess {
  if (principal.admin) {
    const space = db.get<{ spaceId: string; spaceName: string }>('SELECT id AS spaceId, name AS spaceName FROM spaces WHERE id = ?', [spaceId]);
    if (!space) throw noAccess();
    if (needed === 'write') {
      throw new ApiError('forbidden', 'The administrator reads every space and writes to none: entries and sources are written by agents');
    }
    return { spaceId: space.spaceId, spaceName: space.spaceName, role: 'read' };
  }
  const row = db.get<SpaceAccess>(
    `SELECT s.id AS spaceId, s.name AS spaceName, g.role AS role
       FROM space_grants g JOIN spaces s ON s.id = g.space_id
      WHERE g.agent_id = ? AND g.space_id = ?`,
    [principal.agentId, spaceId],
  );
  if (!row) throw noAccess();
  if (needed === 'write' && row.role !== 'write') {
    // The caller can already read the space, so saying it exists reveals nothing.
    throw new ApiError('forbidden', 'Write access to this space is required');
  }
  return { spaceId: row.spaceId, spaceName: row.spaceName, role: row.role };
}

/** The spaces the caller is granted, ordered by name. */
export function listGrantedSpaces(db: Db, principal: Principal): SpaceSummary[] {
  if (principal.admin) {
    return db.all<{ id: string; name: string }>('SELECT id, name FROM spaces ORDER BY name').map((row) => ({ id: row.id, name: row.name, role: 'read' }));
  }
  return db
    .all<SpaceSummary>(
      `SELECT s.id AS id, s.name AS name, g.role AS role
         FROM space_grants g JOIN spaces s ON s.id = g.space_id
        WHERE g.agent_id = ?
        ORDER BY s.name`,
      [principal.agentId],
    )
    .map((row) => ({ id: row.id, name: row.name, role: row.role }));
}

/** Wraps a handler that needs an authenticated agent, and tags the access-log line with its id. */
export function withAgent(deps: AuthDeps, handler: AgentHandler): Handler {
  return (context) => {
    // A token, when one is sent, is the whole answer: a cookie never stands in for a wrong token.
    const principal =
      deps.web === undefined || context.headers.authorization !== undefined
        ? authenticate(deps.db, context.headers, deps.clock)
        : authenticateSession(deps, deps.web, context);
    context.log.agent = principal.agentId;
    if (principal.session) context.log.via_session = principal.session.kind;
    // After authentication: an invalid token must not be able to spend a valid one's allowance.
    deps.rateLimiter?.consume(principal.credentialId);
    return handler(context, principal);
  };
}
