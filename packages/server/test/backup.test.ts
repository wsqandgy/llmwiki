import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { canonicalJson } from '@llmwiki/contracts';

import { backupDataDir, restoreDataDir } from '../src/backup/service.ts';
import { main } from '../src/cli/main.ts';
import { dataLayout } from '../src/config.ts';
import { openDatabase } from '../src/db/driver.ts';
import { defineMigration, loadMigrations } from '../src/db/migrate.ts';
import { isOperatorError, type OperatorErrorCode } from '../src/operator-error.ts';
import { startServer, type RunningServer } from '../src/server.ts';
import { call, makeTempDir, modeOf, startTestServer, type CallResult, type TempDir, type TestServer } from './support.ts';

const fails = (code: OperatorErrorCode) => (error: unknown) => isOperatorError(error, code);
/** Text that occurs nowhere else, to look for in the bytes of a database file. */
const MARKER = 'qzx-restore-marker-91827';

/**
 * A backup is a moment in the past. These tests take one, let the administrator take
 * something away afterwards, restore, and check that it stays taken away.
 */
describe('backup and restore', () => {
  let old: TestServer;
  let scratch: TempDir;
  let restored: RunningServer | undefined;
  let manual: string;
  let writer: string;
  let reader: string;
  let secret: string;
  let handbook: string;
  let entry: string;

  const space = (id: string = manual): string => `/api/v1/spaces/${id}`;
  const put = (path: string, body: string): Promise<CallResult> =>
    old.api('PUT', `${space()}/raw/by-path`, { token: writer, body: { path, body, expectedRev: 0, expectedStateSeq: 0 } });
  const compile = async (rawId: string, title: string, body: string): Promise<string> => {
    const ctx = await old.api('POST', `${space()}/compile/context`, { token: writer, body: { rawIds: [rawId] } });
    const payload = {
      manifest: ctx.body.manifest,
      inputs: [{ rawId, status: 'done' }],
      operations: [{ type: 'manual', title, summary: `${title}怎样办理`, body, addSources: [rawId] }],
    };
    const requestId = createHash('sha256').update(canonicalJson(payload)).digest('hex');
    const applied = await old.api('POST', `${space()}/compile/apply`, { token: writer, body: { requestId, ...payload } });
    assert.equal(applied.status, 200, applied.text);
    return applied.body.objects[0].wikiId as string;
  };
  /** Starts a server on a restored directory and returns how to reach it. */
  const serve = async (dataDir: string) => {
    restored = await startServer({ dataDir, port: 0 });
    const target = restored;
    return {
      api: (method: string, path: string, token?: string, body?: unknown) =>
        call({ port: target.port }, method, path, { ...(token === undefined ? {} : { token }), ...(body === undefined ? {} : { body }) }),
      admin: (method: string, path: string, body?: unknown) => call({ socketPath: target.adminSocketPath }, method, path, body === undefined ? {} : { body }),
    };
  };
  const bytesOf = (dataDir: string): Buffer => {
    const { dbPath } = dataLayout(dataDir);
    return Buffer.concat([dbPath, `${dbPath}-wal`].filter((file) => existsSync(file)).map((file) => readFileSync(file)));
  };

  beforeEach(async () => {
    old = await startTestServer();
    scratch = makeTempDir();
    manual = await old.createSpace('manual');
    writer = (await old.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token;
    reader = (await old.createAgent('reader-b', { space: 'manual', role: 'read' })).token.token;
    secret = (await put('notes/secret.md', `# 内部纪要\n\n这份纪要含有 ${MARKER}，不得外传。\n`)).body.rawId;
    handbook = (await put('manuals/handbook.md', '# 门店手册\n\n每天 08:30 前到店，清点备用金 500 元并签字。\n')).body.rawId;
    entry = await compile(secret, '内部纪要要点', `## 要点\n\n纪要里提到 ${MARKER}，只限当事人知晓。\n`);
  });

  afterEach(async () => {
    await restored?.close();
    restored = undefined;
    await old.stop();
    scratch.remove();
  });

  it('writes a checked copy while the server runs, and never replaces a file', async () => {
    const report = await backupDataDir({ dataDir: old.dataDir });
    assert.match(report.path, /backups\/backup-\d{8}T\d{6}Z\.db$/);
    assert.equal(modeOf(report.path), 0o600);
    assert.equal(report.schemaVersion, loadMigrations().length);
    // Nothing but the copy: checking it leaves no files beside it.
    assert.deepEqual(readdirSync(join(old.dataDir, 'backups')), [report.path.split('/').at(-1)]);

    const copy = openDatabase({ path: report.path, readOnly: true });
    assert.equal(copy.get<{ n: number }>('SELECT COUNT(*) AS n FROM raw')!.n, 2);
    copy.close();
    // The server did not notice.
    assert.equal((await old.api('GET', `${space()}/raw`, { token: reader })).status, 200);

    const named = join(scratch.root, 'named.db');
    assert.equal((await backupDataDir({ dataDir: old.dataDir, out: named })).path, named);
    await assert.rejects(backupDataDir({ dataDir: old.dataDir, out: named }), fails('output_file'));
    await assert.rejects(backupDataDir({ dataDir: old.dataDir, out: join(scratch.root, 'missing', 'x.db') }), fails('output_file'));
    await assert.rejects(backupDataDir({ dataDir: join(scratch.root, 'nothing-here') }), fails('invalid_data_dir'));
  });

  it('restores only into a new or empty directory, and leaves it empty when the backup is no good', async () => {
    const backup = (await backupDataDir({ dataDir: old.dataDir })).path;

    await assert.rejects(restoreDataDir({ from: backup, dataDir: old.dataDir }), fails('invalid_data_dir'));
    await assert.rejects(restoreDataDir({ from: backup, dataDir: scratch.dataDir, previousDir: scratch.dataDir }), fails('invalid_data_dir'));
    await assert.rejects(restoreDataDir({ from: join(scratch.root, 'no-such.db'), dataDir: scratch.dataDir }), fails('invalid_backup'));

    const garbage = join(scratch.root, 'garbage.db');
    writeFileSync(garbage, 'this is not a database, however long it is. '.repeat(200));
    await assert.rejects(restoreDataDir({ from: garbage, dataDir: scratch.dataDir }), fails('invalid_backup'));
    const foreign = join(scratch.root, 'foreign.db');
    const other = openDatabase({ path: foreign });
    other.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)');
    other.checkpoint();
    other.close();
    await assert.rejects(restoreDataDir({ from: foreign, dataDir: scratch.dataDir }), fails('invalid_backup'));
    // Whatever went wrong, nothing is left behind: the same command can be run again with a good backup.
    assert.equal(existsSync(scratch.dataDir), false);

    // A backup from an older server is brought up to this one; one from a newer server is refused.
    const next = loadMigrations().length + 1;
    const extra = defineMigration(next, 'extra', 'CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT;');
    const upgraded = await restoreDataDir({ from: backup, dataDir: join(scratch.root, 'upgraded'), migrations: [...loadMigrations(), extra] });
    assert.deepEqual([upgraded.migrated, upgraded.schemaVersion], [[next], next]);
    await assert.rejects(restoreDataDir({ from: backup, dataDir: scratch.dataDir, migrations: loadMigrations().slice(0, 1) }), fails('invalid_backup'));
    assert.equal(existsSync(scratch.dataDir), false);

    const empty = join(scratch.root, 'empty');
    mkdirSync(empty);
    const report = await restoreDataDir({ from: backup, dataDir: empty });
    assert.equal(report.dataDir, empty);
    assert.equal(modeOf(empty), 0o700);
    assert.equal(modeOf(join(empty, 'llmwiki.db')), 0o600);
  });

  it('revokes every token, including one that was valid when the backup was taken', async () => {
    const backup = (await backupDataDir({ dataDir: old.dataDir })).path;
    // Afterwards the administrator revokes the reader's token. The backup still has it as valid.
    assert.equal((await old.admin('POST', '/admin/agents/reader-b/tokens/revoke', { all: true })).status, 200);

    const report = await restoreDataDir({ from: backup, dataDir: scratch.dataDir });
    assert.equal(report.revokedTokens, 2);
    assert.equal(report.replayed, null);
    assert.deepEqual(report.spaces, [{ id: manual, name: 'manual', sources: 2, entries: 1 }]);
    assert.deepEqual(report.grants, [
      { agent: 'codex-a', space: 'manual', role: 'write' },
      { agent: 'reader-b', space: 'manual', role: 'read' },
    ]);

    const fresh = await serve(scratch.dataDir);
    for (const token of [reader, writer]) assert.equal((await fresh.api('GET', `${space()}/raw`, token)).status, 401);
    // The content is there, behind a token issued after the restore.
    const issued = await fresh.admin('POST', '/admin/agents/codex-a/tokens');
    assert.equal(issued.status, 201);
    const listed = await fresh.api('GET', `${space()}/raw`, issued.body.token);
    assert.deepEqual(listed.body.items.map((item: { path: string }) => item.path).sort(), ['manuals/handbook.md', 'notes/secret.md']);
    const found = await fresh.api('POST', `${space()}/query`, issued.body.token, { query: '备用金' });
    assert.equal(found.body.raws[0].rawId, handbook);
    // The directory the backup came from still serves its own tokens.
    assert.equal((await old.api('GET', `${space()}/raw`, { token: writer })).status, 200);
  });

  it('does not bring back access that was withdrawn after the backup, when the old directory can be read', async () => {
    const privateSpace = await old.createSpace('private');
    assert.equal((await old.admin('PUT', '/admin/agents/reader-b/grants', { space: 'private', role: 'write' })).status, 200);
    const backup = (await backupDataDir({ dataDir: old.dataDir })).path;
    // Afterwards: the reader loses the manual space and is lowered to read on the private one. The token stays.
    await old.admin('PUT', '/admin/agents/reader-b/grants', { space: 'manual', role: null });
    await old.admin('PUT', '/admin/agents/reader-b/grants', { space: 'private', role: 'read' });
    // Granted after the backup: not in it, and not invented by the restore.
    await old.admin('PUT', '/admin/agents/codex-a/grants', { space: 'private', role: 'read' });

    const blind = await restoreDataDir({ from: backup, dataDir: join(scratch.root, 'blind') });
    assert.equal(blind.replayed, null);
    // Without the old directory the withdrawn access is back, and the report shows it for review.
    assert.deepEqual(blind.grants.filter((grant) => grant.agent === 'reader-b'), [
      { agent: 'reader-b', space: 'manual', role: 'read' },
      { agent: 'reader-b', space: 'private', role: 'write' },
    ]);

    const report = await restoreDataDir({ from: backup, dataDir: scratch.dataDir, previousDir: old.dataDir });
    assert.deepEqual(report.replayed!.grants, [
      { agent: 'reader-b', space: 'manual', from: 'read', to: 'none' },
      { agent: 'reader-b', space: 'private', from: 'write', to: 'read' },
    ]);
    assert.deepEqual(report.grants, [
      { agent: 'codex-a', space: 'manual', role: 'write' },
      { agent: 'reader-b', space: 'private', role: 'read' },
    ]);

    const fresh = await serve(scratch.dataDir);
    const token = (await fresh.admin('POST', '/admin/agents/reader-b/tokens')).body.token as string;
    assert.equal((await fresh.api('GET', `${space()}/raw`, token)).status, 403);
    assert.equal((await fresh.api('GET', `${space(privateSpace)}/raw`, token)).status, 200);
    assert.equal((await fresh.api('PUT', `${space(privateSpace)}/raw/by-path`, token, { path: 'a.md', body: '# A\n', expectedRev: 0, expectedStateSeq: 0 })).status, 403);
  });

  it('purges again what was purged after the backup, down to the bytes on disk', async () => {
    const backup = (await backupDataDir({ dataDir: old.dataDir })).path;
    assert.ok(readFileSync(backup).includes(MARKER));
    const purged = await old.admin('POST', `/admin/spaces/manual/raw/purge`, { rawId: secret, withEntries: true });
    assert.equal(purged.status, 200, purged.text);
    await old.admin('POST', `/admin/spaces/manual/raw/archive`, { rawId: handbook });

    // Without the old directory the purged document is back, and the report cannot know.
    const blindDir = join(scratch.root, 'blind');
    const blind = await restoreDataDir({ from: backup, dataDir: blindDir });
    assert.equal(blind.replayed, null);
    assert.deepEqual(blind.spaces, [{ id: manual, name: 'manual', sources: 2, entries: 1 }]);
    assert.ok(bytesOf(blindDir).includes(MARKER));

    const report = await restoreDataDir({ from: backup, dataDir: scratch.dataDir, previousDir: old.dataDir });
    assert.deepEqual(
      { sources: report.replayed!.purgedSources, revisions: report.replayed!.purgedRevisions, archived: report.replayed!.archivedSources },
      { sources: 1, revisions: 1, archived: [handbook] },
    );
    assert.deepEqual(report.spaces, [{ id: manual, name: 'manual', sources: 1, entries: 0 }]);
    assert.equal(bytesOf(scratch.dataDir).includes(MARKER), false);

    const fresh = await serve(scratch.dataDir);
    const token = (await fresh.admin('POST', '/admin/agents/codex-a/tokens')).body.token as string;
    assert.equal((await fresh.api('GET', `${space()}/raw/${secret}`, token)).status, 404);
    assert.equal((await fresh.api('GET', `${space()}/wiki/${entry}`, token)).status, 404);
    const found = await fresh.api('POST', `${space()}/query`, token, { query: MARKER });
    assert.deepEqual([found.body.wikis, found.body.raws], [[], []]);
    // The old directory was only read.
    assert.equal((await old.api('GET', `${space()}/raw`, { token: writer })).status, 200);
  });

  it('refuses a previous directory that belongs to another installation', async () => {
    const backup = (await backupDataDir({ dataDir: old.dataDir })).path;
    const stranger = await startTestServer();
    try {
      await assert.rejects(restoreDataDir({ from: backup, dataDir: scratch.dataDir, previousDir: stranger.dataDir }), fails('invalid_data_dir'));
      await assert.rejects(restoreDataDir({ from: backup, dataDir: scratch.dataDir, previousDir: join(scratch.root, 'nowhere') }), fails('invalid_data_dir'));
      assert.equal(existsSync(scratch.dataDir), false);
      // An empty directory that was there before is left there, and left empty.
      mkdirSync(scratch.dataDir);
      await assert.rejects(restoreDataDir({ from: backup, dataDir: scratch.dataDir, previousDir: stranger.dataDir }), fails('invalid_data_dir'));
      assert.deepEqual(readdirSync(scratch.dataDir), []);
      assert.equal((await restoreDataDir({ from: backup, dataDir: scratch.dataDir, previousDir: old.dataDir })).revokedTokens, 2);
    } finally {
      await stranger.stop();
    }
  });

  it('is driven from the command line, and says what has to be reviewed', async () => {
    const run = async (...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
      let stdout = '';
      let stderr = '';
      const code = await main(argv, {
        stdout: { write: (text: string) => (stdout += text) },
        stderr: { write: (text: string) => (stderr += text) },
        env: {},
        program: { node: '/usr/local/bin/node', script: '/opt/llm wiki/bin.js' },
      });
      return { code, stdout, stderr };
    };

    const made = await run('backup', '--data', old.dataDir, '--json');
    assert.equal(made.code, 0, made.stderr);
    const backup = JSON.parse(made.stdout).path as string;
    await old.admin('PUT', '/admin/agents/reader-b/grants', { space: 'manual', role: null });

    const usage = await run('restore', '--data', scratch.dataDir);
    assert.deepEqual([usage.code, /--from BACKUP is required/.test(usage.stderr)], [2, true]);
    const refused = await run('restore', '--from', backup, '--data', old.dataDir, '--json');
    assert.equal(refused.code, 1);
    assert.equal(JSON.parse(refused.stderr).code, 'invalid_data_dir');

    const blind = await run('restore', '--from', backup, '--data', join(scratch.root, 'blind'));
    assert.equal(blind.code, 0, blind.stderr);
    assert.match(blind.stdout, /Revoked 2 access tokens: no token from the backup works\./);
    assert.match(blind.stdout, /No --previous directory was given\. Whatever was purged, archived or un-granted after the backup is back\./);
    assert.match(blind.stdout, /manual +2 +1/);
    assert.match(blind.stdout, /reader-b +manual +read/);

    const replayed = await run('restore', '--from', backup, '--data', scratch.dataDir, '--previous', old.dataDir);
    assert.equal(replayed.code, 0, replayed.stderr);
    assert.match(replayed.stdout, /0 purged sources, 0 purged wiki revisions, 1 grant reduced\./);
    assert.match(replayed.stdout, /reader-b on manual: read -> none/);
    assert.doesNotMatch(replayed.stdout, /reader-b +manual +read/);

    const unit = await run('systemd-unit', '--data', '/var/lib/llmwiki', '--user', 'kb', '--port', '9000');
    assert.equal(unit.code, 0, unit.stderr);
    assert.match(unit.stdout, /^User=kb$/m);
    assert.match(unit.stdout, /^ExecStart=\/usr\/local\/bin\/node "\/opt\/llm wiki\/bin\.js" start --data \/var\/lib\/llmwiki --host 127\.0\.0\.1 --port 9000$/m);
    assert.equal((await run('systemd-unit', '--data', '/var/lib/llmwiki', '--user', 'Not A User')).code, 2);
    // What the server is to be started with goes into the unit.
    const behindProxy = await run('systemd-unit', '--data', '/var/lib/llmwiki', '--trust-proxy', '--rate-limit', '600', '--no-web');
    assert.match(behindProxy.stdout, /^ExecStart=.+ start --data \/var\/lib\/llmwiki --host 127\.0\.0\.1 --port 8787 --rate-limit 600 --no-web --trust-proxy$/m);
    assert.equal((await run('systemd-unit', '--data', '/var/lib/llmwiki', '--rate-limit', 'many')).code, 2);
  });
});

describe('query text in the access log', () => {
  it('is left out unless the administrator asks for it', async () => {
    for (const logQueries of [false, true]) {
      const server = await startTestServer({ logQueries });
      try {
        const manual = await server.createSpace('manual');
        const token = (await server.createAgent('codex-a', { space: 'manual', role: 'read' })).token.token;
        assert.equal((await server.api('POST', `/api/v1/spaces/${manual}/query`, { token, body: { query: '备用金怎么清点' } })).status, 200);
        const line = server.logs.map((text) => JSON.parse(text)).find((item) => item.route === '/api/v1/spaces/:spaceId/query');
        assert.equal(line.status, 200);
        if (logQueries) assert.deepEqual([line.query, line.wikiHits, line.rawHits], ['备用金怎么清点', 0, 0]);
        else assert.equal(server.logs.join('\n').includes('备用金'), false);
      } finally {
        await server.stop();
      }
    }
  });
});

describe('refusals in the access log', () => {
  it('names the refusal and the failed check, and nothing of what was sent', async () => {
    const server = await startTestServer();
    try {
      const manual = await server.createSpace('manual');
      const token = (await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token;
      const space = `/api/v1/spaces/${manual}`;
      assert.equal((await server.api('GET', `${space}/raw`)).status, 401);
      const raw = await server.api('PUT', `${space}/raw/by-path`, { token, body: { path: 'a.md', body: '# 甲\n\n一句话。\n', expectedRev: 0, expectedStateSeq: 0 } });
      const ctx = await server.api('POST', `${space}/compile/context`, { token, body: { rawIds: [raw.body.rawId] } });
      const payload = {
        manifest: ctx.body.manifest,
        inputs: [{ rawId: raw.body.rawId, status: 'done' }],
        operations: [{ type: 'concept', title: '甲的规定', summary: '甲的规定', body: '太短。', addSources: [raw.body.rawId] }],
      };
      const requestId = createHash('sha256').update(canonicalJson(payload)).digest('hex');
      assert.equal((await server.api('POST', `${space}/compile/apply`, { token, body: { requestId, ...payload } })).status, 422);

      const lines = server.logs.map((text) => JSON.parse(text));
      assert.equal(lines.find((line) => line.status === 401).code, 'unauthenticated');
      const rejected = lines.find((line) => line.status === 422);
      assert.deepEqual([rejected.code, rejected.check], ['content_rejected', 'body_too_short']);
      assert.equal(server.logs.join('\n').includes('太短'), false);
      // A request that succeeded carries neither.
      assert.equal('code' in lines.find((line) => line.status === 200 && line.route.endsWith('/compile/context')), false);
    } finally {
      await server.stop();
    }
  });
});
