import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { ErrorCode } from '@llmwiki/contracts';

import { isApiError } from '../src/errors.ts';
import { IdentityService } from '../src/identity/service.ts';
import { generateToken, hashToken, isWellFormedToken } from '../src/identity/tokens.ts';
import { createTestDb, type TestDb } from './helpers.ts';

const fails = (code: ErrorCode) => (error: unknown) => isApiError(error, code);

interface AuditRow {
  action: string;
  actorKind: string;
  actorId: string | null;
  targetKind: string | null;
  targetId: string | null;
  spaceId: string | null;
  detail: string;
}

describe('identity service', () => {
  let t: TestDb;
  let identity: IdentityService;

  beforeEach(() => {
    t = createTestDb();
    identity = new IdentityService(t.db, t.clock);
  });

  afterEach(() => t.close());

  const count = (table: string): number => t.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;
  const audit = (): AuditRow[] =>
    t.db.all<AuditRow>(
      `SELECT action, actor_kind AS actorKind, actor_id AS actorId, target_kind AS targetKind,
              target_id AS targetId, space_id AS spaceId, detail
         FROM audit_events ORDER BY id`,
    );
  const actions = (): string[] => audit().map((row) => row.action);

  describe('tokens', () => {
    it('are lwk_ plus 32 random bytes in base64url, and hash to SHA-256 of the whole string', () => {
      const first = generateToken();
      const second = generateToken();
      assert.match(first.token, /^lwk_[A-Za-z0-9_-]{43}$/);
      assert.equal(Buffer.from(first.token.slice(4), 'base64url').length, 32);
      assert.notEqual(first.token, second.token);
      assert.equal(first.hash, createHash('sha256').update(first.token).digest('hex'));
      assert.equal(hashToken(first.token), first.hash);
      assert.ok(isWellFormedToken(first.token));
      assert.ok(!isWellFormedToken(first.token.slice(0, -1)));
      assert.ok(!isWellFormedToken(`${first.token}=`));
    });
  });

  describe('spaces', () => {
    it('stores names NFKC-normalised, trimmed and lower-cased', () => {
      assert.equal(identity.createSpace({ name: '  Manual ' }).name, 'manual');
      // Full-width letters and digits fold to ASCII; a decomposed accent composes.
      assert.equal(identity.createSpace({ name: '\uff30\uff52\uff49\uff56\uff41\uff54\uff45\uff12' }).name, 'private2');
      assert.equal(identity.createSpace({ name: 'Cafe\u0301' }).name, 'caf\u00e9');
      assert.equal(identity.createSpace({ name: '\u7b14\u8bb0_2-b' }).name, '\u7b14\u8bb0_2-b');
      assert.equal(identity.createSpace({ name: 'a'.repeat(64) }).name.length, 64);
    });

    it('rejects names outside the rules', () => {
      for (const name of ['', '   ', '-draft', '_draft', 'two words', 'a/b', 'a.b', 'a'.repeat(65), 's_0123456789abcdef']) {
        assert.throws(() => identity.createSpace({ name }), fails('invalid_request'), `name: ${JSON.stringify(name)}`);
      }
      assert.equal(count('spaces'), 0);
      assert.equal(count('audit_events'), 0);
    });

    it('reserves "all" in every spelling, on create and on rename', () => {
      for (const name of ['all', ' ALL ', '\uff41\uff4c\uff4c']) {
        assert.throws(() => identity.createSpace({ name }), fails('invalid_request'));
      }
      identity.createSpace({ name: 'manual' });
      assert.throws(() => identity.renameSpace('manual', 'All'), fails('invalid_request'));
      assert.equal(identity.getSpace('manual').name, 'manual');
    });

    it('reports a duplicate name as a conflict, also when it only matches after normalisation', () => {
      identity.createSpace({ name: 'manual' });
      assert.throws(() => identity.createSpace({ name: 'manual' }), fails('conflict'));
      assert.throws(() => identity.createSpace({ name: ' MANUAL' }), fails('conflict'));
      assert.equal(count('spaces'), 1);
      assert.deepEqual(actions(), ['space.create']);
    });

    it('finds a space by id or by name, and lists them by name', () => {
      const manual = identity.createSpace({ name: 'manual' });
      const drafts = identity.createSpace({ name: 'drafts', quotaBytes: 1000 });
      assert.deepEqual(identity.getSpace(manual.id), manual);
      assert.deepEqual(identity.getSpace('Manual'), manual);
      assert.deepEqual(identity.listSpaces(), [drafts, manual]);
      assert.deepEqual(drafts, {
        id: drafts.id,
        name: 'drafts',
        quotaBytes: 1000,
        usedBytes: 0,
        createdAt: drafts.createdAt,
      });
      assert.match(manual.id, /^s_[0-9a-z]{16}$/);
      assert.throws(() => identity.getSpace('nowhere'), fails('not_found'));
      assert.throws(() => identity.getSpace('s_0000000000000000'), fails('not_found'));
    });

    it('keeps the id and the grants when a space is renamed', () => {
      const space = identity.createSpace({ name: 'manual' });
      identity.createSpace({ name: 'private' });
      const { agent } = identity.createAgent({ name: 'codex-a', grant: { space: 'manual', role: 'write' } });

      const renamed = identity.renameSpace('manual', 'Handbook');
      assert.equal(renamed.id, space.id);
      assert.equal(renamed.name, 'handbook');
      assert.equal(renamed.createdAt, space.createdAt);
      assert.deepEqual(identity.getAgent(agent.id).grants, [{ spaceId: space.id, spaceName: 'handbook', role: 'write' }]);
      assert.throws(() => identity.getSpace('manual'), fails('not_found'));

      assert.throws(() => identity.renameSpace('handbook', 'private'), fails('conflict'));
      assert.throws(() => identity.renameSpace('nowhere', 'somewhere'), fails('not_found'));
      assert.equal(identity.getSpace(space.id).name, 'handbook');
    });

    it('sets and clears a quota', () => {
      const space = identity.createSpace({ name: 'manual' });
      assert.equal(space.quotaBytes, null);
      assert.equal(identity.setSpaceQuota('manual', 5000).quotaBytes, 5000);
      assert.equal(identity.setSpaceQuota(space.id, 0).quotaBytes, 0);
      assert.equal(identity.setSpaceQuota('manual', null).quotaBytes, null);
      for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => identity.setSpaceQuota('manual', bad), fails('invalid_request'));
      }
    });
  });

  describe('agents', () => {
    it('creates an agent with its first grant and first token', () => {
      const space = identity.createSpace({ name: 'manual' });
      const created = identity.createAgent({
        name: ' Codex-A ',
        ownerNote: '  platform team  ',
        grant: { space: 'manual', role: 'read' },
        quotaBytes: 4096,
      });

      assert.ok(isWellFormedToken(created.token.token));
      assert.match(created.agent.id, /^a_[0-9a-z]{16}$/);
      assert.match(created.token.credentialId, /^c_[0-9a-z]{16}$/);
      assert.deepEqual(created.agent, {
        id: created.agent.id,
        name: 'codex-a',
        ownerNote: 'platform team',
        quotaBytes: 4096,
        usedBytes: 0,
        createdAt: created.agent.createdAt,
        grants: [{ spaceId: space.id, spaceName: 'manual', role: 'read' }],
        credentials: [
          { id: created.token.credentialId, createdAt: created.agent.credentials[0]!.createdAt, lastUsedAt: null, revokedAt: null },
        ],
      });
      assert.equal(created.token.agentId, created.agent.id);
      assert.deepEqual(identity.getAgent('CODEX-A'), created.agent);
      assert.deepEqual(identity.getAgent(created.agent.id), created.agent);
    });

    it('creates nothing at all when the initial grant names an unknown space', () => {
      assert.throws(
        () => identity.createAgent({ name: 'codex-a', grant: { space: 'nowhere', role: 'read' } }),
        fails('not_found'),
      );
      assert.equal(count('agents'), 0);
      assert.equal(count('credentials'), 0);
      assert.equal(count('audit_events'), 0);
    });

    it('applies the name rules, without a reserved word, and reports duplicates as conflicts', () => {
      assert.equal(identity.createAgent({ name: 'all' }).agent.name, 'all');
      identity.createAgent({ name: 'codex-a' });
      assert.throws(() => identity.createAgent({ name: 'Codex-A' }), fails('conflict'));
      assert.throws(() => identity.createAgent({ name: 'two words' }), fails('invalid_request'));
      assert.throws(() => identity.createAgent({ name: '' }), fails('invalid_request'));
      assert.equal(count('agents'), 2);
      assert.equal(count('credentials'), 2);
    });

    it('rejects an invalid initial role without creating the agent', () => {
      identity.createSpace({ name: 'manual' });
      assert.throws(
        () => identity.createAgent({ name: 'codex-a', grant: { space: 'manual', role: 'admin' as never } }),
        fails('invalid_request'),
      );
      assert.equal(count('agents'), 0);
    });

    it('trims the owner note and limits it to 200 characters', () => {
      const { agent } = identity.createAgent({ name: 'codex-a' });
      assert.equal(agent.ownerNote, '');
      assert.equal(identity.updateAgent('codex-a', { ownerNote: '  second shift ' }).ownerNote, 'second shift');
      assert.equal(identity.updateAgent(agent.id, { ownerNote: 'x'.repeat(200) }).ownerNote.length, 200);
      // Counted in characters, not UTF-16 units.
      assert.equal([...identity.updateAgent(agent.id, { ownerNote: '\u{1f4d8}'.repeat(200) }).ownerNote].length, 200);
      assert.throws(() => identity.updateAgent(agent.id, { ownerNote: 'x'.repeat(201) }), fails('invalid_request'));
      assert.throws(() => identity.updateAgent(agent.id, { ownerNote: 'line one\nline two' }), fails('invalid_request'));
      assert.throws(() => identity.createAgent({ name: 'claude-b', ownerNote: 'y'.repeat(201) }), fails('invalid_request'));
      assert.throws(() => identity.updateAgent('nobody', { ownerNote: 'x' }), fails('not_found'));
    });

    it('updates the quota and lists agents by name', () => {
      identity.createAgent({ name: 'codex-a' });
      identity.createAgent({ name: 'claude-b' });
      assert.equal(identity.updateAgent('codex-a', { quotaBytes: 10 }).quotaBytes, 10);
      assert.equal(identity.updateAgent('codex-a', { quotaBytes: null }).quotaBytes, null);
      assert.throws(() => identity.updateAgent('codex-a', { quotaBytes: -5 }), fails('invalid_request'));
      assert.deepEqual(
        identity.listAgents().map((agent) => agent.name),
        ['claude-b', 'codex-a'],
      );
    });
  });

  describe('credentials', () => {
    it('stores only a digest: the plaintext is nowhere in the database file', () => {
      const { token } = identity.createAgent({ name: 'codex-a' });
      const second = identity.issueToken('codex-a');

      const stored = t.db.all<{ tokenHash: string }>('SELECT token_hash AS tokenHash FROM credentials ORDER BY created_at');
      assert.deepEqual(
        stored.map((row) => row.tokenHash),
        [hashToken(token.token), hashToken(second.token)],
      );

      t.db.checkpoint();
      const files = [t.path, `${t.path}-wal`].filter((path) => existsSync(path)).map((path) => readFileSync(path));
      const bytes = Buffer.concat(files);
      // The digest is there, which shows that this byte search can find what was written.
      assert.ok(bytes.includes(hashToken(token.token)));
      for (const issued of [token, second]) {
        assert.ok(!bytes.includes(issued.token), 'the plaintext token is in the database file');
        assert.ok(!bytes.includes(issued.token.slice(4)), 'the random part of the token is in the database file');
      }
    });

    it('supports rotation: a second token works alongside the first, and each is revoked on its own', () => {
      const { agent, token: first } = identity.createAgent({ name: 'codex-a' });
      const second = identity.issueToken(agent.id);
      assert.notEqual(second.token, first.token);
      assert.equal(second.agentId, agent.id);
      assert.equal(identity.getAgent('codex-a').credentials.length, 2);

      assert.equal(identity.revokeCredential('codex-a', first.credentialId), 1);
      const afterFirst = identity.getAgent('codex-a').credentials;
      const revokedAt = afterFirst.find((credential) => credential.id === first.credentialId)!.revokedAt;
      assert.ok(revokedAt);
      assert.equal(afterFirst.find((credential) => credential.id === second.credentialId)!.revokedAt, null);

      // Revoking again changes nothing, not even the time of revocation.
      assert.equal(identity.revokeCredential('codex-a', first.credentialId), 0);
      assert.equal(
        identity.getAgent('codex-a').credentials.find((credential) => credential.id === first.credentialId)!.revokedAt,
        revokedAt,
      );

      const third = identity.issueToken('codex-a');
      assert.equal(identity.revokeAllCredentials('codex-a'), 2);
      assert.equal(identity.revokeAllCredentials('codex-a'), 0);
      const all = identity.getAgent('codex-a').credentials;
      assert.equal(all.length, 3);
      assert.ok(all.every((credential) => credential.revokedAt !== null));
      assert.ok(all.some((credential) => credential.id === third.credentialId));
    });

    it('does not revoke a credential through the wrong agent', () => {
      const a = identity.createAgent({ name: 'codex-a' });
      identity.createAgent({ name: 'claude-b' });
      assert.throws(() => identity.revokeCredential('claude-b', a.token.credentialId), fails('not_found'));
      assert.throws(() => identity.revokeCredential('codex-a', 'c_0000000000000000'), fails('not_found'));
      assert.throws(() => identity.revokeCredential('nobody', a.token.credentialId), fails('not_found'));
      assert.throws(() => identity.issueToken('nobody'), fails('not_found'));
      assert.equal(identity.getAgent('codex-a').credentials[0]!.revokedAt, null);
    });
  });

  describe('grants', () => {
    it('keeps one row per agent and space while the role changes, and removes it on null', () => {
      const space = identity.createSpace({ name: 'manual' });
      const { agent } = identity.createAgent({ name: 'codex-a' });
      const row = () =>
        t.db.get<{ role: string; createdAt: string; updatedAt: string }>(
          'SELECT role, created_at AS createdAt, updated_at AS updatedAt FROM space_grants WHERE agent_id = ? AND space_id = ?',
          [agent.id, space.id],
        );

      assert.deepEqual(identity.setGrant('codex-a', 'manual', 'read').grants, [
        { spaceId: space.id, spaceName: 'manual', role: 'read' },
      ]);
      const asRead = row()!;
      assert.deepEqual(identity.setGrant(agent.id, space.id, 'write').grants, [
        { spaceId: space.id, spaceName: 'manual', role: 'write' },
      ]);
      const asWrite = row()!;
      assert.equal(count('space_grants'), 1);
      assert.equal(asWrite.role, 'write');
      assert.equal(asWrite.createdAt, asRead.createdAt);
      assert.notEqual(asWrite.updatedAt, asRead.updatedAt);

      assert.deepEqual(identity.setGrant('codex-a', 'manual', null).grants, []);
      assert.equal(count('space_grants'), 0);
      assert.deepEqual(identity.setGrant('codex-a', 'manual', null).grants, []);
    });

    it('rejects unknown agents, unknown spaces and unknown roles', () => {
      identity.createSpace({ name: 'manual' });
      identity.createAgent({ name: 'codex-a' });
      assert.throws(() => identity.setGrant('nobody', 'manual', 'read'), fails('not_found'));
      assert.throws(() => identity.setGrant('codex-a', 'nowhere', 'read'), fails('not_found'));
      assert.throws(() => identity.setGrant('codex-a', 'manual', 'admin' as never), fails('invalid_request'));
      assert.equal(count('space_grants'), 0);
    });
  });

  describe('audit trail', () => {
    it('records every mutation as an admin action with its target', () => {
      const space = identity.createSpace({ name: 'manual', quotaBytes: 100 });
      identity.renameSpace('manual', 'handbook');
      identity.setSpaceQuota('handbook', null);
      const { agent, token } = identity.createAgent({
        name: 'codex-a',
        ownerNote: 'platform team',
        grant: { space: 'handbook', role: 'read' },
      });
      identity.updateAgent('codex-a', { ownerNote: 'second shift', quotaBytes: 9 });
      const second = identity.issueToken('codex-a');
      identity.setGrant('codex-a', 'handbook', 'write');
      identity.setGrant('codex-a', 'handbook', null);
      identity.revokeCredential('codex-a', token.credentialId);
      identity.revokeAllCredentials('codex-a');

      const rows = audit();
      assert.ok(rows.every((row) => row.actorKind === 'admin' && row.actorId === null));
      assert.deepEqual(
        rows.map((row) => [row.action, row.targetKind, row.targetId, row.spaceId, JSON.parse(row.detail) as unknown]),
        [
          ['space.create', 'space', space.id, space.id, { name: 'manual', quotaBytes: 100 }],
          ['space.rename', 'space', space.id, space.id, { from: 'manual', to: 'handbook' }],
          ['space.quota', 'space', space.id, space.id, { from: 100, to: null }],
          ['agent.create', 'agent', agent.id, null, { name: 'codex-a', ownerNote: 'platform team', quotaBytes: null }],
          ['grant.set', 'grant', agent.id, space.id, { agentName: 'codex-a', spaceName: 'handbook', role: 'read', previousRole: null }],
          ['token.issue', 'credential', token.credentialId, null, { agentId: agent.id, agentName: 'codex-a' }],
          [
            'agent.update',
            'agent',
            agent.id,
            null,
            {
              name: 'codex-a',
              previousOwnerNote: 'platform team',
              ownerNote: 'second shift',
              previousQuotaBytes: null,
              quotaBytes: 9,
            },
          ],
          ['token.issue', 'credential', second.credentialId, null, { agentId: agent.id, agentName: 'codex-a' }],
          ['grant.set', 'grant', agent.id, space.id, { agentName: 'codex-a', spaceName: 'handbook', role: 'write', previousRole: 'read' }],
          ['grant.remove', 'grant', agent.id, space.id, { agentName: 'codex-a', spaceName: 'handbook', role: null, previousRole: 'write' }],
          ['token.revoke', 'credential', token.credentialId, null, { agentId: agent.id, agentName: 'codex-a', all: false }],
          ['token.revoke', 'credential', second.credentialId, null, { agentId: agent.id, agentName: 'codex-a', all: true }],
        ],
      );
    });

    it('never contains a token or its digest', () => {
      identity.createSpace({ name: 'manual' });
      const { token } = identity.createAgent({ name: 'codex-a', grant: { space: 'manual', role: 'write' } });
      const second = identity.issueToken('codex-a');
      identity.revokeCredential('codex-a', token.credentialId);
      identity.revokeAllCredentials('codex-a');

      const everything = JSON.stringify(t.db.all('SELECT * FROM audit_events'));
      assert.ok(everything.includes(token.credentialId));
      for (const issued of [token, second]) {
        assert.ok(!everything.includes(issued.token));
        assert.ok(!everything.includes(issued.token.slice(4)));
        assert.ok(!everything.includes(hashToken(issued.token)));
      }
      assert.ok(!everything.includes('lwk_'));
    });

    it('records nothing for a rejected request or for a request that changes nothing', () => {
      identity.createSpace({ name: 'manual' });
      const { token } = identity.createAgent({ name: 'codex-a', grant: { space: 'manual', role: 'read' } });
      identity.revokeCredential('codex-a', token.credentialId);
      const before = actions();

      assert.throws(() => identity.createSpace({ name: 'manual' }), fails('conflict'));
      assert.throws(() => identity.createAgent({ name: 'codex-a' }), fails('conflict'));
      identity.renameSpace('manual', 'Manual');
      identity.setSpaceQuota('manual', null);
      identity.updateAgent('codex-a', { ownerNote: '', quotaBytes: null });
      identity.setGrant('codex-a', 'manual', 'read');
      identity.revokeCredential('codex-a', token.credentialId);
      identity.revokeAllCredentials('codex-a');

      assert.deepEqual(actions(), before);
    });
  });
});
