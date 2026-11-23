import { API_PREFIX, type QueryResponse } from '@llmwiki/contracts';

import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import type { Handler } from '../http/listener.ts';
import type { Router } from '../http/router.ts';
import { listGrantedSpaces, requireSpaceRole, withAgent, type Principal } from '../identity/auth.ts';
import { expectObject, expectOnlyKeys } from '../input.ts';
import { search } from './search.ts';
import type { QueryStatsRecorder } from './stats.ts';

export interface QueryRouteDeps {
  db: Db;
  clock: Clock;
  queryStats: QueryStatsRecorder;
  /**
   * Write the text of every query into the access log. Off unless the administrator turns it
   * on: what people ask is often more sensitive than what is stored, and the log is a plain
   * file that no purge reaches.
   */
  logQueries?: boolean;
}

/** As much of a query as goes into one log line. */
const LOGGED_QUERY_CHARS = 200;

const MAX_SPACES_PER_QUERY = 100;

function runSearch(
  deps: QueryRouteDeps,
  principal: Principal,
  spaceIds: readonly string[],
  body: Record<string, unknown>,
  log: Record<string, string | number>,
): QueryResponse {
  const started = performance.now();
  const { query, limit, tags } = body;
  const response = search(deps.db, {
    spaceIds,
    query,
    ...(limit === undefined ? {} : { limit }),
    ...(tags === undefined ? {} : { tags }),
  });
  const withHits = new Set<string>();
  for (const hit of response.wikis) withHits.add(hit.spaceId);
  for (const hit of response.raws) withHits.add(hit.spaceId);
  // The statistics are about what agents ask; the administrator looking around is not that.
  if (!principal.admin) deps.queryStats.record(principal.agentId, spaceIds, withHits, performance.now() - started);
  if (deps.logQueries === true && typeof query === 'string') {
    log['query'] = Array.from(query).slice(0, LOGGED_QUERY_CHARS).join('');
    log['wikiHits'] = response.wikis.length;
    log['rawHits'] = response.raws.length;
  }
  return response;
}

export function registerQuery(router: Router<Handler>, deps: QueryRouteDeps): void {
  const { db } = deps;

  router.on(
    'POST',
    `${API_PREFIX}/spaces/:spaceId/query`,
    withAgent(deps, async (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'read');
      const body = expectObject(await context.json());
      expectOnlyKeys(body, ['query', 'limit', 'tags']);
      // The grant is read again after the body arrived: this is the state the search runs against.
      requireSpaceRole(db, principal, spaceId, 'read');
      return { body: runSearch(deps, principal, [spaceId], body, context.log) };
    }),
  );

  // Cross-space search. The requested spaces are intersected with the caller's grants before
  // anything is searched, so no channel can surface a space the caller cannot read.
  router.on(
    'POST',
    `${API_PREFIX}/query`,
    withAgent(deps, async (context, principal) => {
      const body = expectObject(await context.json());
      expectOnlyKeys(body, ['query', 'limit', 'tags', 'spaces']);
      const requested = body['spaces'];
      const granted = listGrantedSpaces(db, principal).map((space) => space.id);

      let spaceIds: string[];
      let skipped: string[] = [];
      if (requested === 'all') {
        spaceIds = granted;
      } else if (
        Array.isArray(requested) &&
        requested.length > 0 &&
        requested.length <= MAX_SPACES_PER_QUERY &&
        requested.every((value): value is string => typeof value === 'string')
      ) {
        const allowed = new Set(granted);
        const unique = [...new Set(requested)];
        spaceIds = unique.filter((id) => allowed.has(id));
        skipped = unique.filter((id) => !allowed.has(id));
      } else {
        throw new ApiError(
          'invalid_request',
          `"spaces" must be "all" or a list of 1 to ${MAX_SPACES_PER_QUERY} space ids`,
        );
      }

      const response = runSearch(deps, principal, spaceIds, body, context.log);
      return { body: skipped.length > 0 ? { ...response, skippedSpaces: skipped } : response };
    }),
  );
}
