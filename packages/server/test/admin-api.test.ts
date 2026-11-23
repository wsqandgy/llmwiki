import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';

import { dataLayout } from '../src/config.ts';
import { openDatabase } from '../src/db/driver.ts';
import { hashToken } from '../src/identity/tokens.ts';
import { call, startTestServer, type CallResult, type TestServer } from './support.ts';

const TOKEN_SHAPE = /^lwk_[A-Za-z0-9_-]{43}$/;

function assertError(reply: CallResult, status: number, code: string, message?: RegExp): void {
  assert.equal(reply.status, status, reply.text);
  assert.equal(reply.body.code, code, reply.text);
  if (message) assert.match(reply.body.message, message);
}

describe('admin API', () => {
  let t: TestServer;
  let serial = 0;
  /** A name no other test in this file uses: the suite shares one server. */
  let unique: (stem: string) => string;

  before(async () => {
    t = await startTestServer();
  });
  after(() => t.stop());
  beforeEach(() => {
    serial += 1;
    const tag = serial;
    unique = (stem) => `${stem}-${tag}`;
  });

  describe('spaces', () => {
    it('creates, lists, renames and sets the quota of a space', async () => {
      const name = unique('manual');
      const created = await t.admin('POST', '/admin/spaces', { name: ` ${name.toUpperCase()} `, quotaBytes: 2048 });
      assert.equal(created.status, 201);
      assert.deepEqual(created.body, {
        id: created.body.id,
        name,
        quotaBytes: 2048,
        usedBytes: 0,
        createdAt: created.body.createdAt,
      });
      assert.match(created.body.id, /^s_/);

      const listed = await t.admin('GET', '/admin/spaces');
      assert.equal(listed.status, 200);
      assert.ok(listed.body.spaces.some((space: { id: string }) => space.id === created.body.id));
      const names = listed.body.spaces.map((space: { name: string }) => space.name);
      assert.deepEqual(names, [...names].sort());

      // By name, then by id.
      const renamed = await t.admin('PATCH', `/admin/spaces/${name}`, { name: unique('handbook') });
      assert.equal(renamed.status, 200);
      assert.deepEqual(renamed.body, { ...created.body, name: unique('handbook') });
      const unlimited = await t.admin('PATCH', `/admin/spaces/${created.body.id}`, { quotaBytes: null });
      assert.deepEqual(unlimited.body, { ...created.body, name: unique('handbook'), quotaBytes: null });
      const both = await t.admin('PATCH', `/admin/spaces/${created.body.id}`, { name, quotaBytes: 7 });
      assert.deepEqual(both.body, { ...created.body, quotaBytes: 7 });
    });

    it('validates request bodies', async () => {
      const name = unique('manual');
      assertError(await t.admin('POST', '/admin/spaces', {}), 400, 'invalid_request', /"name" is required/);
      assertError(await t.admin('POST', '/admin/spaces', { name: 7 }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/spaces', { name: '  ' }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/spaces', { name: 'two words' }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/spaces', { name: 'ALL' }), 400, 'invalid_request', /reserved/);
      assertError(await t.admin('POST', '/admin/spaces', { name, color: 'red' }), 400, 'invalid_request', /unknown field "color"/);
      assertError(await t.admin('POST', '/admin/spaces', { name, quotaBytes: -1 }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/spaces', { name, quotaBytes: '10' }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/spaces', [name]), 400, 'invalid_request');
      assertError(
        await call({ socketPath: t.server.adminSocketPath }, 'POST', '/admin/spaces', { rawBody: '{"name": ' }),
        400,
        'invalid_request',
        /not valid JSON/,
      );
      assertError(await t.admin('POST', '/admin/spaces'), 400, 'invalid_request', /body is required/);

      // None of the rejected requests created the space.
      const listed = await t.admin('GET', '/admin/spaces');
      assert.ok(listed.body.spaces.every((space: { name: string }) => space.name !== name));

      assert.equal((await t.admin('POST', '/admin/spaces', { name })).status, 201);
      assertError(await t.admin('PATCH', `/admin/spaces/${name}`, {}), 400, 'invalid_request', /at least one of/);
      assertError(await t.admin('PATCH', `/admin/spaces/${name}`, { id: 's_1' }), 400, 'invalid_request');
      assertError(await t.admin('PATCH', `/admin/spaces/${name}`, { name: 'all' }), 400, 'invalid_request');
    });

    it('answers 409 for a duplicate name and 404 for an unknown space', async () => {
      const name = unique('manual');
      const other = unique('private');
      assert.equal((await t.admin('POST', '/admin/spaces', { name })).status, 201);
      assert.equal((await t.admin('POST', '/admin/spaces', { name: other })).status, 201);
      assertError(await t.admin('POST', '/admin/spaces', { name: name.toUpperCase() }), 409, 'conflict');
      assertError(await t.admin('PATCH', `/admin/spaces/${other}`, { name }), 409, 'conflict');
      assertError(await t.admin('PATCH', `/admin/spaces/${unique('nowhere')}`, { name: unique('x') }), 404, 'not_found');
      assertError(await t.admin('PATCH', '/admin/spaces/s_0000000000000000', { quotaBytes: 1 }), 404, 'not_found');
    });
  });

  describe('agents', () => {
    it('creates an agent with a grant and a token, then shows and updates it', async () => {
      const space = unique('manual');
      const name = unique('codex');
      const spaceId = await t.createSpace(space);

      const created = await t.admin('POST', '/admin/agents', {
        name,
        ownerNote: '  platform team ',
        grant: { space, role: 'write' },
        quotaBytes: 1000,
      });
      assert.equal(created.status, 201);
      const { agent, token } = created.body;
      assert.match(token.token, TOKEN_SHAPE);
      assert.deepEqual(token, { agentId: agent.id, credentialId: agent.credentials[0].id, token: token.token });
      assert.deepEqual(agent, {
        id: agent.id,
        name,
        ownerNote: 'platform team',
        quotaBytes: 1000,
        usedBytes: 0,
        createdAt: agent.createdAt,
        grants: [{ spaceId, spaceName: space, role: 'write' }],
        credentials: [{ id: token.credentialId, createdAt: agent.credentials[0].createdAt, lastUsedAt: null, revokedAt: null }],
      });

      // Shown by name and by id; the token is never returned again.
      for (const ref of [name, agent.id]) {
        const shown = await t.admin('GET', `/admin/agents/${ref}`);
        assert.equal(shown.status, 200);
        assert.deepEqual(shown.body, agent);
        assert.ok(!shown.text.includes('lwk_'));
      }
      const listed = await t.admin('GET', '/admin/agents');
      assert.deepEqual(
        listed.body.agents.find((entry: { id: string }) => entry.id === agent.id),
        agent,
      );
      assert.ok(!listed.text.includes('lwk_'));

      const updated = await t.admin('PATCH', `/admin/agents/${name}`, { ownerNote: 'second shift', quotaBytes: null });
      assert.equal(updated.status, 200);
      assert.deepEqual(updated.body, { ...agent, ownerNote: 'second shift', quotaBytes: null });

      // The token works on the public API, and using it shows up as lastUsedAt.
      assert.equal((await t.api('GET', '/api/v1/spaces', { token: token.token })).status, 200);
      const used = await t.admin('GET', `/admin/agents/${name}`);
      assert.match(used.body.credentials[0].lastUsedAt, /^\d{4}-\d\d-\d\dT/);
    });

    it('validates request bodies and creates nothing on failure', async () => {
      const name = unique('codex');
      const space = unique('manual');
      await t.createSpace(space);
      assertError(await t.admin('POST', '/admin/agents', {}), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/agents', { name, token: 'mine' }), 400, 'invalid_request', /unknown field/);
      assertError(await t.admin('POST', '/admin/agents', { name, ownerNote: 'x'.repeat(201) }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/agents', { name, grant: space }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/agents', { name, grant: { space } }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/agents', { name, grant: { space, role: 'admin' } }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/agents', { name, grant: { space, role: 'read', extra: 1 } }), 400, 'invalid_request');
      assertError(await t.admin('POST', '/admin/agents', { name, grant: { space: unique('nowhere'), role: 'read' } }), 404, 'not_found');
      assertError(await t.admin('GET', `/admin/agents/${name}`), 404, 'not_found');

      assert.equal((await t.admin('POST', '/admin/agents', { name })).status, 201);
      assertError(await t.admin('POST', '/admin/agents', { name }), 409, 'conflict');
      assertError(await t.admin('PATCH', `/admin/agents/${name}`, {}), 400, 'invalid_request');
      assertError(await t.admin('PATCH', `/admin/agents/${name}`, { name: 'other' }), 400, 'invalid_request');
      assertError(await t.admin('PATCH', `/admin/agents/${unique('nobody')}`, { ownerNote: 'x' }), 404, 'not_found');
    });
  });

  describe('tokens', () => {
    it('issues additional tokens and revokes one or all of them', async () => {
      const name = unique('codex');
      const { agent, token: first } = await t.createAgent(name);

      const issued = await t.admin('POST', `/admin/agents/${name}/tokens`);
      assert.equal(issued.status, 201);
      assert.deepEqual(Object.keys(issued.body).sort(), ['agentId', 'credentialId', 'token']);
      assert.equal(issued.body.agentId, agent.id);
      assert.match(issued.body.token, TOKEN_SHAPE);
      assert.notEqual(issued.body.token, first.token);

      const revoke = `/admin/agents/${agent.id}/tokens/revoke`;
      assert.deepEqual((await t.admin('POST', revoke, { credentialId: first.credentialId })).body, { revoked: 1 });
      assert.deepEqual((await t.admin('POST', revoke, { credentialId: first.credentialId })).body, { revoked: 0 });
      assert.deepEqual((await t.admin('POST', revoke, { all: true })).body, { revoked: 1 });
      assert.deepEqual((await t.admin('POST', revoke, { all: true })).body, { revoked: 0 });

      const shown = await t.admin('GET', `/admin/agents/${name}`);
      assert.equal(shown.body.credentials.length, 2);
      assert.ok(shown.body.credentials.every((credential: { revokedAt: string | null }) => credential.revokedAt !== null));
    });

    it('validates revoke requests', async () => {
      const name = unique('codex');
      const { token } = await t.createAgent(name);
      const other = await t.createAgent(unique('claude'));
      const revoke = `/admin/agents/${name}/tokens/revoke`;

      assertError(await t.admin('POST', revoke, {}), 400, 'invalid_request', /exactly one of/);
      assertError(await t.admin('POST', revoke, { credentialId: token.credentialId, all: true }), 400, 'invalid_request');
      assertError(await t.admin('POST', revoke, { all: false }), 400, 'invalid_request');
      assertError(await t.admin('POST', revoke, { all: 'yes' }), 400, 'invalid_request');
      assertError(await t.admin('POST', revoke, { credentialId: 5 }), 400, 'invalid_request');
      assertError(await t.admin('POST', revoke, { credential: token.credentialId }), 400, 'invalid_request');
      assertError(await t.admin('POST', revoke, { credentialId: other.token.credentialId }), 404, 'not_found');
      assertError(await t.admin('POST', `/admin/agents/${unique('nobody')}/tokens/revoke`, { all: true }), 404, 'not_found');
      assertError(await t.admin('POST', `/admin/agents/${unique('nobody')}/tokens`), 404, 'not_found');

      // After all those rejections both tokens still work.
      assert.equal((await t.api('GET', '/api/v1/spaces', { token: token.token })).status, 200);
      assert.equal((await t.api('GET', '/api/v1/spaces', { token: other.token.token })).status, 200);
    });
  });

  describe('grants', () => {
    it('sets, changes and removes a grant', async () => {
      const space = unique('manual');
      const name = unique('codex');
      const spaceId = await t.createSpace(space);
      const { agent } = await t.createAgent(name);
      const put = (body: unknown): Promise<CallResult> => t.admin('PUT', `/admin/agents/${name}/grants`, body);

      const read = await put({ space, role: 'read' });
      assert.equal(read.status, 200);
      assert.deepEqual(read.body, { ...agent, grants: [{ spaceId, spaceName: space, role: 'read' }] });
      assert.deepEqual((await put({ space: spaceId, role: 'write' })).body.grants, [{ spaceId, spaceName: space, role: 'write' }]);
      assert.deepEqual((await put({ space, role: null })).body.grants, []);
      assert.deepEqual((await put({ space, role: null })).body.grants, []);
    });

    it('validates grant requests', async () => {
      const space = unique('manual');
      const name = unique('codex');
      await t.createSpace(space);
      await t.createAgent(name);
      const put = (body: unknown): Promise<CallResult> => t.admin('PUT', `/admin/agents/${name}/grants`, body);

      assertError(await put({ space }), 400, 'invalid_request', /"role" is required/);
      assertError(await put({ role: 'read' }), 400, 'invalid_request');
      assertError(await put({ space, role: 'none' }), 400, 'invalid_request');
      assertError(await put({ space, role: 'admin' }), 400, 'invalid_request');
      assertError(await put({ space, role: 'read', agent: name }), 400, 'invalid_request');
      assertError(await put({ space: unique('nowhere'), role: 'read' }), 404, 'not_found');
      assertError(await t.admin('PUT', `/admin/agents/${unique('nobody')}/grants`, { space, role: 'read' }), 404, 'not_found');
      assert.deepEqual((await t.admin('GET', `/admin/agents/${name}`)).body.grants, []);
    });
  });

  describe('exposure', () => {
    it('is not reachable over TCP: every admin route answers 404 there', async () => {
      const name = unique('manual');
      const { token } = await t.createAgent(unique('codex'));
      const attempts: Array<[string, string, unknown?]> = [
        ['POST', '/admin/spaces', { name }],
        ['GET', '/admin/spaces'],
        ['PATCH', `/admin/spaces/${name}`, { name: unique('x') }],
        ['POST', '/admin/agents', { name }],
        ['GET', '/admin/agents'],
        ['GET', `/admin/agents/${name}`],
        ['PATCH', `/admin/agents/${name}`, { ownerNote: 'x' }],
        ['POST', `/admin/agents/${name}/tokens`],
        ['POST', `/admin/agents/${name}/tokens/revoke`, { all: true }],
        ['PUT', `/admin/agents/${name}/grants`, { space: name, role: 'read' }],
      ];
      for (const [method, path, body] of attempts) {
        for (const options of [{}, { token: token.token }]) {
          const reply = await t.api(method, path, { ...options, ...(body === undefined ? {} : { body }) });
          assert.equal(reply.status, 404, `${method} ${path}`);
          assert.deepEqual(reply.body, { code: 'not_found', message: 'No such endpoint', retryable: false });
        }
      }
      const spaces = await t.admin('GET', '/admin/spaces');
      assert.ok(spaces.body.spaces.every((space: { name: string }) => space.name !== name));
    });

    it('serves only the admin API on the socket: public routes answer 404 there', async () => {
      const { token } = await t.createAgent(unique('codex'));
      for (const path of ['/api/v1/meta', '/api/v1/spaces', '/healthz', '/readyz']) {
        const reply = await call({ socketPath: t.server.adminSocketPath }, 'GET', path, { token: token.token });
        assert.equal(reply.status, 404, path);
      }
    });
  });
});

describe('admin API and stored secrets', () => {
  it('leaves no plaintext token in the database files or the audit trail', async () => {
    const t = await startTestServer();
    const { dbPath } = dataLayout(t.dataDir);
    let tokens: string[];
    let bytes: Buffer;
    let auditText: string;
    try {
      await t.createSpace('manual');
      const { token } = await t.createAgent('codex-a', { space: 'manual', role: 'write' });
      const issued = await t.admin('POST', '/admin/agents/codex-a/tokens');
      tokens = [token.token, issued.body.token as string];
      assert.equal((await t.api('GET', '/api/v1/spaces', { token: tokens[1]! })).status, 200);
      await t.admin('POST', '/admin/agents/codex-a/tokens/revoke', { credentialId: token.credentialId });

      // Closing checkpoints, so the main file now holds everything that was written.
      await t.server.close();
      bytes = Buffer.concat([dbPath, `${dbPath}-wal`].filter((path) => existsSync(path)).map((path) => readFileSync(path)));
      const db = openDatabase({ path: dbPath, readOnly: true });
      try {
        auditText = JSON.stringify(db.all('SELECT * FROM audit_events'));
      } finally {
        db.close();
      }
    } finally {
      await t.stop();
    }

    assert.ok(bytes.includes(hashToken(tokens[0]!)), 'the digest should be findable in the file');
    assert.match(auditText, /"token\.issue"/);
    assert.match(auditText, /"token\.revoke"/);
    for (const token of tokens) {
      assert.ok(!bytes.includes(token));
      assert.ok(!bytes.includes(token.slice(4)));
      assert.ok(!auditText.includes(token.slice(4)));
      assert.ok(!auditText.includes(hashToken(token)));
    }
    assert.ok(!t.logs.join('\n').includes('lwk_'));
  });
});
