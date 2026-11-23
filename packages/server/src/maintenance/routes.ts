import { API_PREFIX } from '@llmwiki/contracts';

import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import type { Handler } from '../http/listener.ts';
import type { Router } from '../http/router.ts';
import { requireSpaceRole, withAgent } from '../identity/auth.ts';
import { readPositiveInt } from '../raw/routes.ts';
import { getStatus } from './status.ts';

export interface StatusRouteDeps {
  db: Db;
  clock: Clock;
}

export function registerStatus(router: Router<Handler>, deps: StatusRouteDeps): void {
  router.on(
    'GET',
    `${API_PREFIX}/spaces/:spaceId/status`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      // Write access: the view lists hidden entries, which readers must not learn about.
      // The administrator already knows of them, and looks without being able to write.
      requireSpaceRole(deps.db, principal, spaceId, principal.admin ? 'read' : 'write');
      const kind = context.query.get('kind');
      const cursor = context.query.get('cursor');
      const limit = readPositiveInt(context.query, 'limit');
      return {
        body: getStatus(deps.db, spaceId, {
          ...(kind === null ? {} : { kind }),
          ...(cursor === null ? {} : { cursor }),
          ...(limit === undefined ? {} : { limit }),
        }),
      };
    }),
  );
}
