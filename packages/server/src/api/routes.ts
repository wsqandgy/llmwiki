import { API_PREFIX, WEB_PREFIX, type HealthResponse, type MetaResponse, type SpacesListResponse } from '@llmwiki/contracts';

import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { registerCompile, registerWiki } from '../compile/routes.ts';
import { ApiError } from '../errors.ts';
import { registerGraph } from '../graph/routes.ts';
import type { Handler } from '../http/listener.ts';
import { Router, type Method } from '../http/router.ts';
import { listGrantedSpaces, withAgent, type WebAccess } from '../identity/auth.ts';
import type { RateLimiter } from '../identity/rate-limit.ts';
import { registerStatus } from '../maintenance/routes.ts';
import { registerRaw } from '../raw/routes.ts';
import { registerQuery } from '../retrieval/routes.ts';
import type { QueryStatsRecorder } from '../retrieval/stats.ts';
import { registerTags } from '../tags/routes.ts';
import { MIN_CLI_VERSION, SERVER_VERSION } from '../version.ts';
import { registerWeb, type WebDeps } from '../web/routes.ts';

/** What every public feature module receives. Add shared services here, not module-level state. */
export interface ApiDeps {
  db: Db;
  clock: Clock;
  queryStats: QueryStatsRecorder;
  rateLimiter?: RateLimiter;
  /** See `QueryRouteDeps.logQueries`. */
  logQueries?: boolean;
  /** Set when the web interface is served: a session cookie is then accepted where a token is. */
  web?: WebAccess;
  /** Everything the web interface itself needs; with it, its routes are registered. */
  webInterface?: Pick<WebDeps, 'web' | 'loginLimiter' | 'assets'>;
}

export type ApiRouter = Router<Handler>;

const PROBE_PATHS: ReadonlySet<string> = new Set(['/healthz', '/readyz']);

/**
 * Refuses anything outside the public prefixes, so an admin route cannot end up on the TCP
 * port by accident. The web interface has a prefix of its own; what it lets the
 * administrator's session reach is chosen there, route by route.
 */
class PublicRouter extends Router<Handler> {
  override on(method: Method, pattern: string, handler: Handler): this {
    const allowed = pattern.startsWith(`${API_PREFIX}/`) || pattern.startsWith(`${WEB_PREFIX}/`) || pattern === '/' || PROBE_PATHS.has(pattern);
    if (!allowed) throw new Error(`Public routes must live under ${API_PREFIX}/ or ${WEB_PREFIX}/: ${pattern}`);
    return super.on(method, pattern, handler);
  }
}

const OK: HealthResponse = { status: 'ok' };

function registerProbes(router: ApiRouter, deps: ApiDeps): void {
  router.on('GET', '/healthz', () => ({ body: OK }));
  router.on('GET', '/readyz', () => {
    try {
      // Reads the first page of the file, so it fails when the database is gone or locked out.
      deps.db.get('SELECT COUNT(*) AS n FROM sqlite_master');
    } catch {
      throw new ApiError('busy', 'The server is not ready');
    }
    return { body: OK };
  });
}

function registerMeta(router: ApiRouter): void {
  const meta: MetaResponse = { serverVersion: SERVER_VERSION, minCliVersion: MIN_CLI_VERSION, capabilities: ['tags', 'relations', 'graph'] };
  router.on('GET', `${API_PREFIX}/meta`, () => ({ body: meta }));
}

function registerSpaces(router: ApiRouter, deps: ApiDeps): void {
  router.on(
    'GET',
    `${API_PREFIX}/spaces`,
    withAgent(deps, (_context, principal) => {
      const body: SpacesListResponse = { spaces: listGrantedSpaces(deps.db, principal) };
      return { body };
    }),
  );
}

/** The public API: everything served on the TCP port. */
export function buildApiRouter(deps: ApiDeps): ApiRouter {
  const router: ApiRouter = new PublicRouter();
  registerProbes(router, deps);
  registerMeta(router);
  registerSpaces(router, deps);
  // Feature modules register here, one call each. Their handlers are wrapped in
  // `withAgent(deps, …)` and check `requireSpaceRole` before touching a space.
  registerRaw(router, deps);
  registerQuery(router, deps);
  registerStatus(router, deps);
  registerCompile(router, deps);
  registerWiki(router, deps);
  registerTags(router, deps);
  registerGraph(router, deps);
  if (deps.webInterface) registerWeb(router, { ...deps, ...deps.webInterface, webEnabled: true });
  return router;
}
