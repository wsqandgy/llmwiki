/**
 * What the web interface adds to the public port: the page, signing in and out, and a
 * chosen part of the admin API for the administrator's session.
 *
 * Reading and searching need nothing of their own. A session cookie is accepted wherever a
 * token is (`withAgent`), so the page calls the same content API an agent does and is held
 * to the same grants.
 */
import {
  ADMIN_PREFIX,
  WEB_PREFIX,
  type WebInfoResponse,
  type WebSessionResponse,
} from '@llmwiki/contracts';

import { registerAdminRoutes, type AdminDeps } from '../admin/routes.ts';
import { recordAudit } from '../audit.ts';
import { isLoopbackHost } from '../config.ts';
import { ApiError } from '../errors.ts';
import type { Handler, RequestContext } from '../http/listener.ts';
import type { Method, Router } from '../http/router.ts';
import { isSameOrigin, withAgent, type Principal, type WebAccess } from '../identity/auth.ts';
import type { RateLimiter } from '../identity/rate-limit.ts';
import { hashToken, isWellFormedToken } from '../identity/tokens.ts';
import { expectObject, expectOnlyKeys } from '../input.ts';
import { SERVER_VERSION } from '../version.ts';
import type { LoginLimiter } from './login-limit.ts';
import { PASSWORD_MAX_CHARS, hasAdminPassword, verifyAdminPassword } from './password.ts';
import { clearedCookies, createSession, deleteSession, sessionCookie, sweepSessions, type WebSession } from './sessions.ts';
import { serveAsset, type WebAssets } from './static.ts';

export interface WebOptions extends WebAccess {
  /** Let people sign in over plain HTTP from another machine. Off unless the owner insists. */
  insecureHttp: boolean;
}

export interface WebDeps extends AdminDeps {
  rateLimiter?: RateLimiter;
  web: WebOptions;
  loginLimiter: LoginLimiter;
  assets: WebAssets;
}

const WEB_ADMIN_PREFIX = `${WEB_PREFIX}/admin`;
const LOGIN_BODY_LIMIT_BYTES = 16 * 1024;

/**
 * The admin routes the administrator's session may use from a browser. Everything else
 * stays on the socket of the server itself: erasing content, replacing the compile rules,
 * and the password this very session depends on. Those cannot be undone, or reach every
 * agent at once, and are not to be one stolen session away.
 */
const WEB_ADMIN_ROUTES: ReadonlySet<string> = new Set(
  [
    'GET /spaces',
    'POST /spaces',
    'PATCH /spaces/:space',
    'GET /spaces/:space/stats',
    'GET /spaces/:space/withdrawn',
    'POST /spaces/:space/raw/archive',
    'POST /spaces/:space/raw/restore',
    'POST /spaces/:space/wiki/archive',
    'POST /spaces/:space/wiki/restore',
    'GET /spaces/:space/tags',
    'POST /spaces/:space/tags/rename',
    'POST /spaces/:space/tags/delete',
    'GET /rules',
    'GET /agents',
    'POST /agents',
    'GET /agents/:agent',
    'PATCH /agents/:agent',
    'POST /agents/:agent/tokens',
    'POST /agents/:agent/tokens/revoke',
    'PUT /agents/:agent/grants',
    'GET /audit',
  ].map((route) => route.replace(' ', ` ${ADMIN_PREFIX}`)),
);

function header(context: RequestContext, name: string): string | undefined {
  const value = context.headers[name];
  return typeof value === 'string' ? value : undefined;
}

/** Whose attempts to count: the caller, or behind a trusted proxy the address the proxy saw. */
function clientAddress(context: RequestContext, web: WebOptions): string {
  if (web.trustProxy) {
    const forwarded = header(context, 'x-forwarded-for')?.split(',').at(-1)?.trim();
    if (forwarded) return forwarded;
  }
  return context.remoteAddress;
}

/** Whether the person's browser reached this server over HTTPS, as far as the server can tell. */
function isSecure(context: RequestContext, web: WebOptions): boolean {
  if (header(context, 'origin')?.toLowerCase().startsWith('https://')) return true;
  return web.trustProxy && header(context, 'x-forwarded-proto')?.toLowerCase() === 'https';
}

function isLocalRequest(context: RequestContext): boolean {
  const host = header(context, 'host');
  if (host === undefined) return false;
  try {
    return isLoopbackHost(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

function sessionView(principal: Principal, session: WebSession): WebSessionResponse {
  return { kind: session.kind, name: principal.agentName, csrf: session.csrf, expiresAt: session.expiresAt };
}

/** One answer for a wrong token, a wrong password and a password that was never set. */
function signInFailed(): ApiError {
  return new ApiError('unauthenticated', 'Sign-in failed');
}

export function registerWeb(router: Router<Handler>, deps: WebDeps): void {
  const { db, clock, web, assets } = deps;

  router.on('GET', '/', (context) => serveAsset(context, assets.index));
  router.on('GET', `${WEB_PREFIX}/assets/:file`, (context) => {
    const asset = assets.files.get(context.params['file']!);
    if (!asset) throw new ApiError('not_found', 'No such file');
    return serveAsset(context, asset);
  });

  router.on('GET', `${WEB_PREFIX}/info`, () => {
    const body: WebInfoResponse = { serverVersion: SERVER_VERSION, adminLogin: hasAdminPassword(db) };
    return { body };
  });

  router.on('POST', `${WEB_PREFIX}/login`, async (context) => {
    const address = clientAddress(context, web);
    deps.loginLimiter.check(address);
    if (!isSameOrigin(context.headers, web)) throw new ApiError('forbidden', 'Sign in from the page this server serves');
    const secure = isSecure(context, web);
    if (!secure && !web.insecureHttp && !isLocalRequest(context)) {
      throw new ApiError(
        'forbidden',
        'Signing in over plain HTTP from another machine is refused: the token or password would travel unencrypted. Put HTTPS in front of the server.',
      );
    }

    const body = expectObject(await context.json(LOGIN_BODY_LIMIT_BYTES));
    expectOnlyKeys(body, ['token', 'password']);
    const { token, password } = body;
    if ((token === undefined) === (password === undefined)) throw new ApiError('invalid_request', 'Give exactly one of "token" or "password"');

    let principal: Principal | undefined;
    if (typeof token === 'string' && isWellFormedToken(token)) {
      const row = db.get<Omit<Principal, 'admin' | 'session'> & { revokedAt: string | null }>(
        `SELECT c.id AS credentialId, c.revoked_at AS revokedAt, a.id AS agentId, a.name AS agentName, a.owner_note AS ownerNote
           FROM credentials c JOIN agents a ON a.id = c.agent_id
          WHERE c.token_hash = ?`,
        [hashToken(token)],
      );
      if (row && row.revokedAt === null) {
        principal = { agentId: row.agentId, agentName: row.agentName, ownerNote: row.ownerNote, credentialId: row.credentialId };
      }
    } else if (typeof password === 'string' && password.length <= PASSWORD_MAX_CHARS * 4 && (await verifyAdminPassword(db, password))) {
      principal = { agentId: 'admin', agentName: 'administrator', ownerNote: '', credentialId: '', admin: true };
    }
    if (!principal) {
      deps.loginLimiter.failed(address);
      throw signInFailed();
    }
    deps.loginLimiter.succeeded(address);

    const signedIn = principal;
    const started = db.write(() => {
      sweepSessions(db, clock);
      const created = createSession(db, clock, signedIn.admin ? 'admin' : 'agent', signedIn.admin ? null : signedIn.credentialId);
      recordAudit(db, clock, {
        actor: signedIn.admin ? { kind: 'admin' } : { kind: 'agent', id: signedIn.agentId, name: signedIn.agentName, ownerNote: signedIn.ownerNote },
        action: 'web.login',
      });
      return created;
    });
    context.log.agent = signedIn.agentId;
    return {
      body: sessionView(signedIn, started.session),
      headers: { 'set-cookie': sessionCookie(started.cookieValue, started.session.kind, secure) },
    };
  });

  // Who the page is signed in as. A token does not answer here: the page has a session or it has nothing.
  router.on(
    'GET',
    `${WEB_PREFIX}/session`,
    withAgent(deps, (_context, principal) => {
      if (!principal.session) throw new ApiError('unauthenticated', 'Not signed in');
      return { body: sessionView(principal, principal.session) };
    }),
  );

  router.on(
    'POST',
    `${WEB_PREFIX}/logout`,
    withAgent(deps, (_context, principal) => {
      if (principal.session) deleteSession(db, principal.session.idHash);
      return { body: { signedOut: true }, headers: { 'set-cookie': clearedCookies() } };
    }),
  );

  // The same handlers the admin socket has, for the administrator's session only.
  const forAdministrator = (handler: Handler): Handler =>
    withAgent(deps, (context, principal) => {
      if (!principal.admin) throw new ApiError('forbidden', 'Sign in as administrator to manage the server');
      return handler(context);
    });
  registerAdminRoutes(
    {
      on(method: Method, pattern: string, handler: Handler) {
        if (WEB_ADMIN_ROUTES.has(`${method} ${pattern}`)) {
          router.on(method, `${WEB_ADMIN_PREFIX}${pattern.slice(ADMIN_PREFIX.length)}`, forAdministrator(handler));
        }
      },
    },
    deps,
  );
}
