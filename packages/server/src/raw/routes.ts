import { API_PREFIX, RAW_MAX_BYTES } from '@llmwiki/contracts';

import type { Clock } from '../clock.ts';
import type { Db } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import type { Handler } from '../http/listener.ts';
import type { Router } from '../http/router.ts';
import { assertPrincipalStillValid, requireSpaceRole, withAgent } from '../identity/auth.ts';
import { expectObject, expectOnlyKeys, readInteger } from '../input.ts';
import { tagsFromQuery } from '../tags/service.ts';
import { getRawById, getRawByPath, importRaw, listRaw, prepareImport } from './service.ts';

export interface RawRouteDeps {
  db: Db;
  clock: Clock;
}

/** JSON escaping can double the size of a body, and the envelope adds a little. */
const IMPORT_BODY_LIMIT_BYTES = RAW_MAX_BYTES * 2 + 64 * 1024;

const SPACE = `${API_PREFIX}/spaces/:spaceId`;

export function readPositiveInt(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name);
  if (raw === null) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(raw)) throw new ApiError('invalid_request', `"${name}" must be a positive integer`);
  return Number(raw);
}

export function registerRaw(router: Router<Handler>, deps: RawRouteDeps): void {
  const { db } = deps;

  router.on(
    'PUT',
    `${SPACE}/raw/by-path`,
    withAgent(deps, async (context, principal) => {
      const spaceId = context.params['spaceId']!;
      // Checked before the body is read, so an unauthorised caller cannot make the server buffer megabytes.
      requireSpaceRole(db, principal, spaceId, 'write');

      const body = expectObject(await context.json(IMPORT_BODY_LIMIT_BYTES));
      expectOnlyKeys(body, ['path', 'body', 'expectedRev', 'expectedStateSeq']);
      const expected = {
        rev: readInteger(body, 'expectedRev', { min: 0 }),
        stateSeq: readInteger(body, 'expectedStateSeq', { min: 0 }),
      };
      const prepared = prepareImport(body['path'], body['body']);

      // The token or the grant may have been withdrawn while the body was arriving.
      const result = importRaw(deps, spaceId, principal, prepared, expected, () => {
        assertPrincipalStillValid(db, principal);
        requireSpaceRole(db, principal, spaceId, 'write');
      });
      return { body: result };
    }),
  );

  router.on(
    'GET',
    `${SPACE}/raw/by-path`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'read');
      const path = context.query.get('path');
      if (path === null) throw new ApiError('invalid_request', 'The "path" query parameter is required');
      return { body: getRawByPath(db, spaceId, path) };
    }),
  );

  router.on(
    'GET',
    `${SPACE}/raw/:rawId`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'read');
      return { body: getRawById(db, spaceId, context.params['rawId']!, readPositiveInt(context.query, 'rev')) };
    }),
  );

  router.on(
    'GET',
    `${SPACE}/raw`,
    withAgent(deps, (context, principal) => {
      const spaceId = context.params['spaceId']!;
      requireSpaceRole(db, principal, spaceId, 'read');
      const cursor = context.query.get('cursor');
      const limit = readPositiveInt(context.query, 'limit');
      return {
        body: listRaw(db, spaceId, {
          ...(cursor === null ? {} : { cursor }),
          ...(limit === undefined ? {} : { limit }),
          tags: tagsFromQuery(context.query),
        }),
      };
    }),
  );
}
