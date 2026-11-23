import { API_PREFIX } from '@llmwiki/contracts';

import type { Db } from '../db/driver.ts';
import type { Clock } from '../clock.ts';
import type { Handler } from '../http/listener.ts';
import type { Router } from '../http/router.ts';
import { requireSpaceRole, withAgent } from '../identity/auth.ts';
import { readPositiveInt } from '../raw/routes.ts';
import { tagsFromQuery } from '../tags/service.ts';
import { buildGraph, parseEdgeKinds } from './service.ts';

export interface GraphRouteDeps {
  db: Db;
  clock: Clock;
}

export function registerGraph(router: Router<Handler>, deps: GraphRouteDeps): void {
  const { db } = deps;
  router.on(
    'GET',
    `${API_PREFIX}/spaces/:spaceId/graph`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'read');
      const { query } = context;
      const focus = query.get('focus');
      const type = query.get('type');
      const depth = readPositiveInt(query, 'depth');
      const limit = readPositiveInt(query, 'limit');
      const kinds = parseEdgeKinds(query.getAll('kind'));
      return {
        body: buildGraph(db, spaceId, {
          ...(focus === null || focus === '' ? {} : { focus }),
          ...(type === null || type === '' ? {} : { type }),
          ...(depth === undefined ? {} : { depth }),
          ...(limit === undefined ? {} : { limit }),
          ...(kinds === undefined ? {} : { kinds }),
          tags: tagsFromQuery(query),
        }),
      };
    }),
  );
}
