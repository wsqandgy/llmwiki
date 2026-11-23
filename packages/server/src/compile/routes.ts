import { API_PREFIX, COMPILE_APPLY_MAX_BYTES } from '@llmwiki/contracts';

import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import type { Handler } from '../http/listener.ts';
import type { Router } from '../http/router.ts';
import { assertPrincipalStillValid, requireSpaceRole, withAgent } from '../identity/auth.ts';
import { readPositiveInt } from '../raw/routes.ts';
import { loadRules } from '../rules/store.ts';
import { tagsFromQuery } from '../tags/service.ts';
import { getWiki, getWikiBySlug, listWiki } from '../wiki/service.ts';
import { applyCompile, getReceipt } from './apply.ts';
import { buildCompileContext } from './context.ts';

export interface CompileRouteDeps {
  db: Db;
  clock: Clock;
}

const SPACE = `${API_PREFIX}/spaces/:spaceId`;
/** JSON escaping and the envelope add to the documented size of a submission. */
const APPLY_BODY_LIMIT_BYTES = COMPILE_APPLY_MAX_BYTES * 2 + 64 * 1024;

export function registerCompile(router: Router<Handler>, deps: CompileRouteDeps): void {
  const { db } = deps;

  router.on(
    'POST',
    `${SPACE}/compile/context`,
    withAgent(deps, async (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'write');
      const body = await context.json();
      // Read again after the body arrived: the context is built from this state.
      requireSpaceRole(db, principal, spaceId, 'write');
      return { body: buildCompileContext(db, spaceId, body, loadRules(db)) };
    }),
  );

  router.on(
    'POST',
    `${SPACE}/compile/apply`,
    withAgent(deps, async (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'write');
      const body = await context.json(APPLY_BODY_LIMIT_BYTES);
      if (Buffer.byteLength(JSON.stringify(body), 'utf8') > COMPILE_APPLY_MAX_BYTES) {
        throw new ApiError(
          'payload_too_large',
          `One submission may be at most ${COMPILE_APPLY_MAX_BYTES} bytes; submit fewer entries at a time`,
          { limitBytes: COMPILE_APPLY_MAX_BYTES },
        );
      }
      // Identity comes from the token, never from the request body.
      const receipt = applyCompile(deps, spaceId, principal, body, () => {
        assertPrincipalStillValid(db, principal);
        requireSpaceRole(db, principal, spaceId, 'write');
      });
      return { body: receipt };
    }),
  );

  router.on(
    'GET',
    `${SPACE}/compile/receipts/:requestId`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'write');
      return { body: getReceipt(db, spaceId, principal.agentId, context.params['requestId']!) };
    }),
  );
}

export function registerWiki(router: Router<Handler>, deps: CompileRouteDeps): void {
  const { db } = deps;

  router.on(
    'GET',
    `${SPACE}/wiki`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'read');
      const cursor = context.query.get('cursor');
      const limit = readPositiveInt(context.query, 'limit');
      const type = context.query.get('type');
      return {
        body: listWiki(db, spaceId, {
          ...(cursor === null ? {} : { cursor }),
          ...(limit === undefined ? {} : { limit }),
          ...(type === null || type === '' ? {} : { type }),
          tags: tagsFromQuery(context.query),
        }),
      };
    }),
  );

  router.on(
    'GET',
    `${SPACE}/wiki/by-slug`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'read');
      const slug = context.query.get('slug');
      if (slug === null) throw new ApiError('invalid_request', 'The "slug" query parameter is required');
      return { body: getWikiBySlug(db, spaceId, slug) };
    }),
  );

  router.on(
    'GET',
    `${SPACE}/wiki/:wikiId`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'read');
      return { body: getWiki(db, spaceId, context.params['wikiId']!) };
    }),
  );
}
