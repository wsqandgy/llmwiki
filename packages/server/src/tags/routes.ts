import { API_PREFIX } from '@llmwiki/contracts';

import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import type { Handler } from '../http/listener.ts';
import type { Router } from '../http/router.ts';
import { assertPrincipalStillValid, requireSpaceRole, withAgent } from '../identity/auth.ts';
import { expectObject, expectOnlyKeys } from '../input.ts';
import { changeTags, listTags } from './service.ts';

export interface TagRouteDeps {
  db: Db;
  clock: Clock;
}

const SPACE = `${API_PREFIX}/spaces/:spaceId`;

export function registerTags(router: Router<Handler>, deps: TagRouteDeps): void {
  const { db } = deps;

  router.on(
    'GET',
    `${SPACE}/tags`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'read');
      return { body: listTags(db, spaceId) };
    }),
  );

  router.on(
    'POST',
    `${SPACE}/tags`,
    withAgent(deps, async (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'write');
      const body = expectObject(await context.json());
      expectOnlyKeys(body, ['kind', 'id', 'add', 'remove']);
      const actor = { kind: 'agent', id: principal.agentId, name: principal.agentName, ownerNote: principal.ownerNote } as const;
      return {
        body: changeTags(deps, spaceId, actor, body, () => {
          assertPrincipalStillValid(db, principal);
          requireSpaceRole(db, principal, spaceId, 'write');
        }),
      };
    }),
  );
}
