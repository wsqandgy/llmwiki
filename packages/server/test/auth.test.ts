import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { AdminCreateAgentResponse, ErrorBody } from '@llmwiki/contracts';

import { buildApiRouter } from '../src/api/routes.ts';
import { QueryStatsRecorder } from '../src/retrieval/stats.ts';
import type { Clock } from '../src/clock.ts';
import { openDatabase } from '../src/db/driver.ts';
import { ApiError, isApiError } from '../src/errors.ts';
import { createListener, type RequestContext } from '../src/http/listener.ts';
import {
  assertPrincipalStillValid,
  authenticate,
  listGrantedSpaces,
  requireSpaceRole,
  withAgent,
  type Principal,
} from '../src/identity/auth.ts';
import { IdentityService } from '../src/identity/service.ts';
import { generateToken } from '../src/identity/tokens.ts';
import { createTestDb, type TestDb } from './helpers.ts';
import { call } from './support.ts';

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** The error body a caller would receive, or a failure if the call did not throw an ApiError. */
function bodyOf(run: () => unknown): ErrorBody {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error.toBody();
    throw error;
  }
  return assert.fail('expected the call to be rejected');
}

function context(headers: Record<string, string>): RequestContext {
  return {
    method: 'GET',
    params: {},
    query: new URLSearchParams(),
    headers,
    remoteAddress: '127.0.0.1',
    json: () => Promise.reject(new Error('not used')),
    log: {},
  };
}

describe('authentication and authorization', () => {
  let t: TestDb;
  let identity: IdentityService;
  let codex: AdminCreateAgentResponse;
  let principal: Principal;

  beforeEach(() => {
    t = createTestDb();
    identity = new IdentityService(t.db, t.clock);
    identity.createSpace({ name: 'manual' });
    identity.createSpace({ name: 'private' });
    codex = identity.createAgent({ name: 'codex-a', ownerNote: 'platform team', grant: { space: 'manual', role: 'read' } });
    principal = authenticate(t.db, bearer(codex.token.token), t.clock);
  });

  afterEach(() => t.close());

  const lastUsedAt = (credentialId: string): string | null =>
    t.db.get<{ at: string | null }>('SELECT last_used_at AS at FROM credentials WHERE id = ?', [credentialId])!.at;

  describe('authenticate', () => {
    it('resolves a bearer token to the agent and the credential that was used', () => {
      assert.deepEqual(principal, {
        agentId: codex.agent.id,
        agentName: 'codex-a',
        ownerNote: 'platform team',
        credentialId: codex.token.credentialId,
      });
      // The scheme name is case-insensitive.
      assert.deepEqual(authenticate(t.db, { authorization: `bearer ${codex.token.token}` }, t.clock), principal);
    });

    it('answers every kind of bad credential with the same error', () => {
      const revoked = identity.issueToken('codex-a');
      identity.revokeCredential('codex-a', revoked.credentialId);
      const token = codex.token.token;
      const cases: Array<[string, Record<string, string>]> = [
        ['no header', {}],
        ['empty header', { authorization: '' }],
        ['scheme only', { authorization: 'Bearer' }],
        ['scheme and a space', { authorization: 'Bearer ' }],
        ['basic scheme', { authorization: `Basic ${Buffer.from(`codex-a:${token}`).toString('base64')}` }],
        ['another scheme carrying a valid token', { authorization: `Token ${token}` }],
        ['a valid token without a scheme', { authorization: token }],
        ['a valid token followed by more text', { authorization: `Bearer ${token} extra` }],
        ['a valid token with a character missing', { authorization: `Bearer ${token.slice(0, -1)}` }],
        ['a valid token in the wrong header', { 'x-api-key': token }],
        ['not a token at all', { authorization: 'Bearer hello' }],
        ['an unknown well-formed token', bearer(generateToken().token)],
        ['a revoked token', bearer(revoked.token)],
      ];
      const expected: ErrorBody = { code: 'unauthenticated', message: 'A valid access token is required', retryable: false };
      for (const [name, headers] of cases) {
        assert.deepEqual(bodyOf(() => authenticate(t.db, headers, t.clock)), expected, name);
      }
    });

    it('rejects a token on the first call after it is revoked', () => {
      const headers = bearer(codex.token.token);
      authenticate(t.db, headers, t.clock);
      identity.revokeCredential('codex-a', codex.token.credentialId);
      assert.throws(() => authenticate(t.db, headers, t.clock), (error: unknown) => isApiError(error, 'unauthenticated'));
    });

    it('keeps other credentials of the agent valid when one is revoked', () => {
      const second = identity.issueToken('codex-a');
      identity.revokeCredential('codex-a', codex.token.credentialId);
      assert.equal(authenticate(t.db, bearer(second.token), t.clock).credentialId, second.credentialId);
      identity.revokeAllCredentials('codex-a');
      assert.throws(() => authenticate(t.db, bearer(second.token), t.clock), (error: unknown) =>
        isApiError(error, 'unauthenticated'),
      );
    });

    it('writes last_used_at at most once a minute per credential', () => {
      const { token } = identity.createAgent({ name: 'claude-b' });
      const start = Date.parse('2026-03-01T12:00:00.000Z');
      let now = start;
      const clock: Clock = () => new Date(now).toISOString();
      const headers = bearer(token.token);
      const writes = (): number => t.db.get<{ n: number }>('SELECT total_changes() AS n')!.n;

      assert.equal(lastUsedAt(token.credentialId), null);
      authenticate(t.db, headers, clock);
      assert.equal(lastUsedAt(token.credentialId), '2026-03-01T12:00:00.000Z');

      const before = writes();
      for (const offset of [1, 1000, 30_000, 59_999]) {
        now = start + offset;
        authenticate(t.db, headers, clock);
      }
      assert.equal(lastUsedAt(token.credentialId), '2026-03-01T12:00:00.000Z');
      assert.equal(writes(), before, 'authentication wrote to the database inside the interval');

      now = start + 60_000;
      authenticate(t.db, headers, clock);
      assert.equal(lastUsedAt(token.credentialId), '2026-03-01T12:01:00.000Z');

      // A fresh process has no memory of earlier writes; the stored value stands in for it.
      const restarted = openDatabase({ path: t.path });
      try {
        now = start + 90_000;
        authenticate(restarted, headers, clock);
        assert.equal(lastUsedAt(token.credentialId), '2026-03-01T12:01:00.000Z');
        now = start + 120_000;
        authenticate(restarted, headers, clock);
        assert.equal(lastUsedAt(token.credentialId), '2026-03-01T12:02:00.000Z');
      } finally {
        restarted.close();
      }
    });

    it('does not record use for a rejected token', () => {
      identity.revokeCredential('codex-a', codex.token.credentialId);
      const before = lastUsedAt(codex.token.credentialId);
      assert.throws(() => authenticate(t.db, bearer(codex.token.token), () => '2027-01-01T00:00:00.000Z'));
      assert.equal(lastUsedAt(codex.token.credentialId), before);
    });
  });

  describe('assertPrincipalStillValid', () => {
    it('passes for a live credential and fails once it is revoked, also inside a write transaction', () => {
      t.db.write(() => assertPrincipalStillValid(t.db, principal));
      identity.revokeCredential('codex-a', codex.token.credentialId);
      assert.deepEqual(
        bodyOf(() => t.db.write(() => assertPrincipalStillValid(t.db, principal))),
        bodyOf(() => authenticate(t.db, {}, t.clock)),
      );
    });

    it('fails for a credential that does not belong to the agent', () => {
      const other = identity.createAgent({ name: 'claude-b' });
      assert.throws(
        () => assertPrincipalStillValid(t.db, { ...principal, credentialId: other.token.credentialId }),
        (error: unknown) => isApiError(error, 'unauthenticated'),
      );
    });
  });

  describe('requireSpaceRole', () => {
    it('lets a read grant read but not write', () => {
      const manual = identity.getSpace('manual');
      assert.deepEqual(requireSpaceRole(t.db, principal, manual.id, 'read'), {
        spaceId: manual.id,
        spaceName: 'manual',
        role: 'read',
      });
      assert.throws(() => requireSpaceRole(t.db, principal, manual.id, 'write'), (error: unknown) =>
        isApiError(error, 'forbidden'),
      );
    });

    it('lets a write grant read and write', () => {
      const manual = identity.getSpace('manual');
      identity.setGrant('codex-a', 'manual', 'write');
      assert.equal(requireSpaceRole(t.db, principal, manual.id, 'read').role, 'write');
      assert.equal(requireSpaceRole(t.db, principal, manual.id, 'write').role, 'write');
    });

    it('gives the same answer for a space without a grant and a space that does not exist', () => {
      const ungranted = identity.getSpace('private').id;
      const expected: ErrorBody = { code: 'forbidden', message: 'You do not have access to this space', retryable: false };
      for (const needed of ['read', 'write'] as const) {
        assert.deepEqual(bodyOf(() => requireSpaceRole(t.db, principal, ungranted, needed)), expected);
        assert.deepEqual(bodyOf(() => requireSpaceRole(t.db, principal, 's_0000000000000000', needed)), expected);
        assert.deepEqual(bodyOf(() => requireSpaceRole(t.db, principal, '', needed)), expected);
      }
      // Space names are not accepted here, so a guess at a name reveals nothing either.
      assert.deepEqual(bodyOf(() => requireSpaceRole(t.db, principal, 'private', 'read')), expected);
    });

    it('sees a changed or removed grant on the next call', () => {
      const manual = identity.getSpace('manual');
      requireSpaceRole(t.db, principal, manual.id, 'read');
      identity.setGrant('codex-a', 'manual', 'write');
      requireSpaceRole(t.db, principal, manual.id, 'write');
      identity.setGrant('codex-a', 'manual', null);
      assert.throws(() => requireSpaceRole(t.db, principal, manual.id, 'read'), (error: unknown) =>
        isApiError(error, 'forbidden'),
      );
    });

    it('does not let one agent use another agent\'s grant', () => {
      const other = identity.createAgent({ name: 'claude-b', grant: { space: 'private', role: 'write' } });
      const otherPrincipal = authenticate(t.db, bearer(other.token.token), t.clock);
      const manual = identity.getSpace('manual').id;
      const priv = identity.getSpace('private').id;
      assert.throws(() => requireSpaceRole(t.db, otherPrincipal, manual, 'read'), (error: unknown) =>
        isApiError(error, 'forbidden'),
      );
      assert.throws(() => requireSpaceRole(t.db, principal, priv, 'read'), (error: unknown) => isApiError(error, 'forbidden'));
      assert.equal(requireSpaceRole(t.db, otherPrincipal, priv, 'write').spaceName, 'private');
    });
  });

  describe('listGrantedSpaces', () => {
    it('returns only the caller\'s spaces, by name, with the role', () => {
      identity.createSpace({ name: 'archive' });
      identity.setGrant('codex-a', 'archive', 'write');
      assert.deepEqual(listGrantedSpaces(t.db, principal), [
        { id: identity.getSpace('archive').id, name: 'archive', role: 'write' },
        { id: identity.getSpace('manual').id, name: 'manual', role: 'read' },
      ]);
    });
  });

  describe('withAgent', () => {
    it('authenticates, passes the principal on and tags the access log with the agent id', async () => {
      const seen: Principal[] = [];
      const handler = withAgent({ db: t.db, clock: t.clock }, (_context, who) => {
        seen.push(who);
        return { body: { ok: true } };
      });
      const request = context(bearer(codex.token.token));
      assert.deepEqual(await handler(request), { body: { ok: true } });
      assert.deepEqual(seen, [principal]);
      assert.deepEqual(request.log, { agent: codex.agent.id });
    });

    it('does not run the handler or tag the log when authentication fails', () => {
      let ran = false;
      const handler = withAgent({ db: t.db, clock: t.clock }, () => {
        ran = true;
        return { body: {} };
      });
      const request = context({ authorization: 'Bearer nope' });
      assert.throws(() => handler(request), (error: unknown) => isApiError(error, 'unauthenticated'));
      assert.equal(ran, false);
      assert.deepEqual(request.log, {});
    });
  });

  describe('a feature route built from withAgent and requireSpaceRole', () => {
    it('answers 401 and 403 over HTTP without revealing which spaces exist', async () => {
      const deps = { db: t.db, clock: t.clock };
      const router = buildApiRouter({ ...deps, queryStats: new QueryStatsRecorder(t.db, t.clock, { flushIntervalMs: 0 }) });
      // The shape every feature module follows: authenticate, then check the space.
      for (const [method, needed] of [['GET', 'read'], ['PUT', 'write']] as const) {
        router.on(
          method,
          '/api/v1/spaces/:spaceId/probe',
          withAgent(deps, (request, who) => ({
            body: requireSpaceRole(deps.db, who, request.params.spaceId ?? '', needed),
          })),
        );
      }
      const server = createServer(createListener(router));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const target = { port: (server.address() as AddressInfo).port };
      const token = codex.token.token;
      const manual = identity.getSpace('manual').id;
      const ungranted = identity.getSpace('private').id;
      try {
        const granted = await call(target, 'GET', `/api/v1/spaces/${manual}/probe`, { token });
        assert.equal(granted.status, 200);
        assert.deepEqual(granted.body, { spaceId: manual, spaceName: 'manual', role: 'read' });

        // A read grant does not pass a write check.
        const readOnly = await call(target, 'PUT', `/api/v1/spaces/${manual}/probe`, { token });
        assert.equal(readOnly.status, 403);
        assert.equal(readOnly.body.code, 'forbidden');

        const noGrant = await call(target, 'GET', `/api/v1/spaces/${ungranted}/probe`, { token });
        const noSpace = await call(target, 'GET', '/api/v1/spaces/s_0000000000000000/probe', { token });
        const noGrantWrite = await call(target, 'PUT', `/api/v1/spaces/${ungranted}/probe`, { token });
        const noSpaceWrite = await call(target, 'PUT', '/api/v1/spaces/s_0000000000000000/probe', { token });
        for (const reply of [noGrant, noSpace, noGrantWrite, noSpaceWrite]) {
          assert.equal(reply.status, 403);
          assert.equal(reply.text, noGrant.text);
        }
        assert.deepEqual(noGrant.body, { code: 'forbidden', message: 'You do not have access to this space', retryable: false });

        // Authentication comes first: without a token even a granted space answers 401.
        assert.equal((await call(target, 'GET', `/api/v1/spaces/${manual}/probe`)).status, 401);
        assert.equal((await call(target, 'GET', `/api/v1/spaces/${ungranted}/probe`)).status, 401);

        identity.setGrant('codex-a', 'manual', null);
        const removed = await call(target, 'GET', `/api/v1/spaces/${manual}/probe`, { token });
        assert.equal(removed.status, 403);
        assert.equal(removed.text, noGrant.text);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
