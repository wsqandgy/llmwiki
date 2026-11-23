import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { buildApiRouter } from '../src/api/routes.ts';
import { QueryStatsRecorder } from '../src/retrieval/stats.ts';
import { fixedClock } from '../src/clock.ts';
import { dataLayout, isLoopbackHost } from '../src/config.ts';
import { openDatabase } from '../src/db/driver.ts';
import { defineMigration, loadMigrations, schemaVersion } from '../src/db/migrate.ts';
import { isApiError } from '../src/errors.ts';
import type { RequestContext } from '../src/http/listener.ts';
import { IdentityService } from '../src/identity/service.ts';
import { generateToken } from '../src/identity/tokens.ts';
import { isOperatorError, type OperatorErrorCode } from '../src/operator-error.ts';
import { assertRuntimeSupported, probeRuntime } from '../src/runtime-probe.ts';
import { initDataDir, reindexDataDir, startServer, type RunningServer } from '../src/server.ts';
import { TOKENIZER_VERSION } from '../src/text/tokenize.ts';
import { MIN_CLI_VERSION, SERVER_VERSION } from '../src/version.ts';
import { createTestDb } from './helpers.ts';
import { call, makeTempDir, modeOf, startTestServer, type TempDir, type TestServer } from './support.ts';

const fails = (code: OperatorErrorCode) => (error: unknown) => isOperatorError(error, code);
const UNAUTHENTICATED = { code: 'unauthenticated', message: 'A valid access token is required', retryable: false };

describe('runtime probe', () => {
  it('passes on the Node binary that runs the tests', () => {
    assert.deepEqual(
      probeRuntime().map((check) => [check.name, check.ok]),
      [
        ['node_version', true],
        ['sqlite_fts5', true],
        ['sqlite_rollback', true],
      ],
    );
    assertRuntimeSupported();
  });

  it('rejects Node versions older than 22.18 with a readable message', () => {
    for (const version of ['22.17.1', '20.19.0', '18.0.0']) {
      assert.equal(probeRuntime(version)[0]!.ok, false, version);
    }
    for (const version of ['22.18.0', '22.23.0', '24.0.0', '26.5.1']) {
      assert.equal(probeRuntime(version)[0]!.ok, true, version);
    }
    assert.throws(
      () => assertRuntimeSupported('20.19.0'),
      (error: unknown) => isOperatorError(error, 'unsupported_runtime') && /Node 20\.19\.0 is too old; 22\.18 or newer/.test(error.message),
    );
  });
});

describe('public router', () => {
  const request: RequestContext = {
    method: 'GET',
    params: {},
    query: new URLSearchParams(),
    headers: {},
    remoteAddress: '127.0.0.1',
    json: () => Promise.reject(new Error('not used')),
    log: {},
  };

  it('accepts feature routes under the public prefix and nothing else', () => {
    const t = createTestDb();
    try {
      const router = buildApiRouter({ db: t.db, clock: t.clock, queryStats: new QueryStatsRecorder(t.db, t.clock, { flushIntervalMs: 0 }) });
      router.on('GET', '/api/v1/example', () => ({ body: {} }));
      assert.ok(router.match('GET', '/api/v1/example'));
      for (const pattern of ['/admin/spaces', '/admin', '/api/v2/example', '/example', '/api/v1']) {
        assert.throws(() => router.on('GET', pattern, () => ({ body: {} })), /Public routes must live under/, pattern);
        assert.equal(router.match('GET', pattern), undefined);
      }
    } finally {
      t.close();
    }
  });

  it('reports not ready, retryably, when the database cannot be read', async () => {
    const t = createTestDb();
    const router = buildApiRouter({ db: t.db, clock: t.clock, queryStats: new QueryStatsRecorder(t.db, t.clock, { flushIntervalMs: 0 }) });
    const ready = router.match('GET', '/readyz')!.handler;
    const alive = router.match('GET', '/healthz')!.handler;
    try {
      assert.deepEqual(await ready(request), { body: { status: 'ok' } });
    } finally {
      t.close();
    }
    // The connection is closed now: liveness still answers, readiness does not.
    assert.deepEqual(await alive(request), { body: { status: 'ok' } });
    assert.throws(
      () => ready(request),
      (error: unknown) => isApiError(error, 'busy') && error.status === 503 && error.toBody().retryable,
    );
  });
});

describe('isLoopbackHost', () => {
  it('recognises loopback names and addresses only', () => {
    for (const host of ['127.0.0.1', '127.8.9.10', 'localhost', 'LOCALHOST', '::1', '[::1]']) {
      assert.equal(isLoopbackHost(host), true, host);
    }
    for (const host of ['0.0.0.0', '::', '192.0.2.1', '10.0.0.5', 'wiki.example', '1270.0.0.1', '']) {
      assert.equal(isLoopbackHost(host), false, host);
    }
  });
});

describe('initDataDir', () => {
  let temp: TempDir;
  afterEach(() => temp.remove());

  it('creates a private data directory with a migrated database', async () => {
    temp = makeTempDir();
    const report = await initDataDir({ dataDir: temp.dataDir });
    const layout = dataLayout(temp.dataDir);

    assert.deepEqual(report, {
      dataDir: layout.dataDir,
      schemaVersion: loadMigrations().length,
      created: true,
      migrated: loadMigrations().map((migration) => migration.version),
      backupPath: null,
    });
    assert.equal(modeOf(layout.dataDir), 0o700);
    assert.equal(modeOf(layout.backupsDir), 0o700);
    assert.equal(modeOf(layout.dbPath), 0o600);
    assert.deepEqual(readdirSync(layout.backupsDir), []);
    assert.equal(existsSync(layout.adminSocketPath), false);
  });

  it('tightens the mode of a directory that already exists', async () => {
    temp = makeTempDir();
    mkdirSync(temp.dataDir, { mode: 0o755 });
    chmodSync(temp.dataDir, 0o755);
    await initDataDir({ dataDir: temp.dataDir });
    assert.equal(modeOf(temp.dataDir), 0o700);
  });

  it('is idempotent and keeps existing data', async () => {
    temp = makeTempDir();
    await initDataDir({ dataDir: temp.dataDir });
    const { dbPath, backupsDir } = dataLayout(temp.dataDir);

    const db = openDatabase({ path: dbPath });
    const created = new IdentityService(db, fixedClock()).createSpace({ name: 'manual' });
    db.close();

    const again = await initDataDir({ dataDir: temp.dataDir });
    assert.equal(again.created, false);
    assert.deepEqual(again.migrated, []);
    assert.equal(again.backupPath, null);
    assert.equal(again.schemaVersion, loadMigrations().length);
    assert.deepEqual(readdirSync(backupsDir), []);

    const reopened = openDatabase({ path: dbPath });
    try {
      assert.deepEqual(new IdentityService(reopened, fixedClock()).listSpaces(), [created]);
    } finally {
      reopened.close();
    }
  });

  it('backs up an existing database before applying pending migrations', async () => {
    temp = makeTempDir();
    const shipped = loadMigrations();
    await initDataDir({ dataDir: temp.dataDir, migrations: shipped });
    const { dbPath, backupsDir } = dataLayout(temp.dataDir);
    const db = openDatabase({ path: dbPath });
    new IdentityService(db, fixedClock()).createSpace({ name: 'manual' });
    db.close();

    const next = defineMigration(shipped.length + 1, 'upgrade_probe', 'CREATE TABLE upgrade_probe (n INTEGER) STRICT;');
    const lines: string[] = [];
    const report = await initDataDir({
      dataDir: temp.dataDir,
      migrations: [...shipped, next],
      clock: fixedClock('2026-05-04T03:02:01.000Z'),
      log: (line) => lines.push(line),
    });

    const expectedBackup = join(backupsDir, `pre-upgrade-v${shipped.length}-20260504T030201Z.db`);
    assert.deepEqual(report, {
      dataDir: dataLayout(temp.dataDir).dataDir,
      schemaVersion: shipped.length + 1,
      created: false,
      migrated: [shipped.length + 1],
      backupPath: expectedBackup,
    });
    assert.equal(modeOf(expectedBackup), 0o600);
    assert.ok(lines.some((line) => (JSON.parse(line) as { path?: string }).path === expectedBackup));

    const hasProbeTable = (path: string): boolean => {
      const opened = openDatabase({ path, readOnly: true });
      try {
        return opened.get(`SELECT 1 AS found FROM sqlite_master WHERE name = 'upgrade_probe'`) !== undefined;
      } finally {
        opened.close();
      }
    };
    // The backup is the database as it was: old schema, data included.
    assert.equal(hasProbeTable(expectedBackup), false);
    assert.equal(hasProbeTable(dbPath), true);
    const backup = openDatabase({ path: expectedBackup, readOnly: true });
    try {
      assert.equal(backup.get<{ name: string }>('SELECT name FROM spaces')?.name, 'manual');
      assert.equal(backup.get<{ v: number }>('SELECT MAX(version) AS v FROM schema_migrations')?.v, shipped.length);
    } finally {
      backup.close();
    }
  });

  it('refuses to upgrade underneath a running server', async () => {
    temp = makeTempDir();
    const shipped = loadMigrations();
    await initDataDir({ dataDir: temp.dataDir });
    const server = await startServer({ dataDir: temp.dataDir, port: 0 });
    try {
      const next = defineMigration(shipped.length + 1, 'upgrade_probe', 'CREATE TABLE upgrade_probe (n INTEGER) STRICT;');
      await assert.rejects(initDataDir({ dataDir: temp.dataDir, migrations: [...shipped, next] }), fails('already_running'));
      assert.deepEqual(readdirSync(dataLayout(temp.dataDir).backupsDir), []);
      // Nothing pending is still fine while the server runs.
      assert.equal((await initDataDir({ dataDir: temp.dataDir })).created, false);
    } finally {
      await server.close();
    }
  });

  it('reports a path that cannot be a data directory', async () => {
    temp = makeTempDir();
    writeFileSync(temp.dataDir, 'not a directory');
    await assert.rejects(initDataDir({ dataDir: temp.dataDir }), fails('invalid_data_dir'));
  });
});

describe('startServer', () => {
  let temp: TempDir | undefined;
  let running: RunningServer[] = [];

  afterEach(async () => {
    for (const server of running) await server.close();
    running = [];
    temp?.remove();
    temp = undefined;
  });

  const start = async (options: Partial<Parameters<typeof startServer>[0]> = {}): Promise<RunningServer> => {
    const server = await startServer({ dataDir: temp!.dataDir, port: 0, ...options });
    running.push(server);
    return server;
  };

  it('refuses a directory that was never initialised, and leaves it untouched', async () => {
    temp = makeTempDir();
    await assert.rejects(
      startServer({ dataDir: temp.dataDir, port: 0 }),
      (error: unknown) => isOperatorError(error, 'not_initialized') && error.message.includes('llmwiki-server init'),
    );
    assert.equal(existsSync(temp.dataDir), false);

    mkdirSync(temp.dataDir);
    await assert.rejects(startServer({ dataDir: temp.dataDir, port: 0 }), fails('not_initialized'));
    assert.deepEqual(readdirSync(temp.dataDir), []);
  });

  it('refuses a database file without a schema', async () => {
    temp = makeTempDir();
    mkdirSync(temp.dataDir);
    openDatabase({ path: dataLayout(temp.dataDir).dbPath }).close();
    await assert.rejects(
      startServer({ dataDir: temp.dataDir, port: 0 }),
      (error: unknown) => isOperatorError(error, 'not_initialized') && error.message.includes('llmwiki-server init'),
    );
    assert.equal(existsSync(dataLayout(temp.dataDir).adminSocketPath), false);
  });

  it('refuses a database with pending migrations', async () => {
    temp = makeTempDir();
    const shipped = loadMigrations();
    await initDataDir({ dataDir: temp.dataDir });
    const next = defineMigration(shipped.length + 1, 'upgrade_probe', 'CREATE TABLE upgrade_probe (n INTEGER) STRICT;');
    await assert.rejects(
      startServer({ dataDir: temp.dataDir, port: 0, migrations: [...shipped, next] }),
      (error: unknown) =>
        isOperatorError(error, 'migrations_pending') &&
        error.message.includes('llmwiki-server init') &&
        error.message.includes(`schema version ${shipped.length}`),
    );
    assert.equal(existsSync(dataLayout(temp.dataDir).adminSocketPath), false);
    // The refused start did not migrate anything behind the operator's back.
    const db = openDatabase({ path: dataLayout(temp.dataDir).dbPath, readOnly: true });
    try {
      assert.equal(schemaVersion(db), shipped.length);
    } finally {
      db.close();
    }
  });

  it('listens on a private socket inside a private data directory', async () => {
    temp = makeTempDir();
    await initDataDir({ dataDir: temp.dataDir });
    const server = await start();
    const layout = dataLayout(temp.dataDir);

    assert.equal(server.host, '127.0.0.1');
    assert.ok(server.port > 0);
    assert.equal(server.adminSocketPath, layout.adminSocketPath);
    assert.ok(statSync(layout.adminSocketPath).isSocket());
    assert.equal(modeOf(layout.adminSocketPath), 0o600);
    assert.equal(modeOf(layout.dataDir), 0o700);
  });

  it('replaces a stale socket left behind by a crashed server', async () => {
    temp = makeTempDir();
    await initDataDir({ dataDir: temp.dataDir });
    const { adminSocketPath } = dataLayout(temp.dataDir);

    // Closing a listener removes its socket file, so move the file first: what stays behind
    // is a socket nobody listens on, exactly what a killed process leaves.
    const elsewhere = join(temp.root, 'old.sock');
    const crashed = createServer();
    await new Promise<void>((resolve) => crashed.listen(elsewhere, resolve));
    renameSync(elsewhere, adminSocketPath);
    await new Promise<void>((resolve) => crashed.close(() => resolve()));
    assert.ok(statSync(adminSocketPath).isSocket());
    await assert.rejects(call({ socketPath: adminSocketPath }, 'GET', '/admin/spaces'), { code: 'ECONNREFUSED' });

    const server = await start();
    assert.equal((await call({ socketPath: server.adminSocketPath }, 'GET', '/admin/spaces')).status, 200);
    assert.equal(modeOf(adminSocketPath), 0o600);
  });

  it('does not take over a path that is not a socket', async () => {
    temp = makeTempDir();
    await initDataDir({ dataDir: temp.dataDir });
    const { adminSocketPath } = dataLayout(temp.dataDir);
    writeFileSync(adminSocketPath, 'keep me');
    await assert.rejects(startServer({ dataDir: temp.dataDir, port: 0 }), fails('socket_blocked'));
    assert.ok(statSync(adminSocketPath).isFile());
  });

  it('rebuilds the index only while no server is running on the data directory', async () => {
    temp = makeTempDir();
    await assert.rejects(reindexDataDir({ dataDir: temp.dataDir }), fails('invalid_data_dir'));
    await initDataDir({ dataDir: temp.dataDir });
    const running = await start();
    await assert.rejects(reindexDataDir({ dataDir: temp.dataDir }), fails('already_running'));
    await running.close();
    assert.deepEqual(await reindexDataDir({ dataDir: temp.dataDir }), { raws: 0, wikis: 0, hiddenWikis: 0, tokenizerVersion: TOKENIZER_VERSION });
  });

  it('refuses to start a second server on the same data directory', async () => {
    temp = makeTempDir();
    await initDataDir({ dataDir: temp.dataDir });
    const first = await start();

    await assert.rejects(startServer({ dataDir: temp.dataDir, port: 0 }), fails('already_running'));

    // The first server is unharmed: socket, admin API and public API all still answer.
    assert.ok(statSync(first.adminSocketPath).isSocket());
    assert.equal((await call({ socketPath: first.adminSocketPath }, 'GET', '/admin/spaces')).status, 200);
    assert.equal((await call({ port: first.port }, 'GET', '/readyz')).status, 200);
  });

  it('refuses a data directory whose socket path would be too long', async () => {
    temp = makeTempDir();
    const deep = join(temp.root, 'x'.repeat(100));
    await initDataDir({ dataDir: deep });
    await assert.rejects(
      startServer({ dataDir: deep, port: 0 }),
      (error: unknown) => isOperatorError(error, 'socket_path_too_long') && /shorter/.test(error.message),
    );
  });

  it('removes the socket and folds the write-ahead log into the database on close', async () => {
    temp = makeTempDir();
    await initDataDir({ dataDir: temp.dataDir });
    const layout = dataLayout(temp.dataDir);
    const server = await startServer({ dataDir: temp.dataDir, port: 0 });
    const created = await call({ socketPath: server.adminSocketPath }, 'POST', '/admin/spaces', { body: { name: 'manual' } });
    assert.equal(created.status, 201);

    await server.close();
    await server.close();

    assert.equal(existsSync(layout.adminSocketPath), false);
    const wal = `${layout.dbPath}-wal`;
    assert.ok(!existsSync(wal) || statSync(wal).size === 0);
    await assert.rejects(call({ port: server.port }, 'GET', '/healthz'));

    // And the directory can be served again afterwards, with the data in place.
    const again = await start();
    const spaces = await call({ socketPath: again.adminSocketPath }, 'GET', '/admin/spaces');
    assert.deepEqual(
      spaces.body.spaces.map((space: { name: string }) => space.name),
      ['manual'],
    );
  });

  it('warns about a non-loopback address, and cleans up when it cannot listen', async () => {
    temp = makeTempDir();
    await initDataDir({ dataDir: temp.dataDir });
    const lines: string[] = [];
    // 192.0.2.0/24 is reserved for documentation, so no machine has this address.
    await assert.rejects(
      startServer({ dataDir: temp.dataDir, host: '192.0.2.1', port: 0, log: (line) => lines.push(line) }),
      fails('listen_failed'),
    );
    const warnings = lines.map((line) => JSON.parse(line) as { level?: string; msg?: string }).filter((line) => line.level === 'warn');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!.msg!, /192\.0\.2\.1/);
    assert.match(warnings[0]!.msg!, /HTTPS/);
    assert.equal(existsSync(dataLayout(temp.dataDir).adminSocketPath), false);

    const quiet: string[] = [];
    await start({ log: (line) => quiet.push(line) });
    assert.ok(quiet.every((line) => (JSON.parse(line) as { level?: string }).level !== 'warn'));
  });
});

describe('public API', () => {
  let t: TestServer;
  afterEach(() => t.stop());

  it('acceptance: the first request after a token is revoked gets 401', async () => {
    t = await startTestServer();
    await t.createSpace('manual');
    const { token } = await t.createAgent('codex-a', { space: 'manual', role: 'write' });

    const before = await t.api('GET', '/api/v1/spaces', { token: token.token });
    assert.equal(before.status, 200);

    const revoked = await t.admin('POST', '/admin/agents/codex-a/tokens/revoke', { credentialId: token.credentialId });
    assert.deepEqual(revoked.body, { revoked: 1 });

    const after = await t.api('GET', '/api/v1/spaces', { token: token.token });
    assert.equal(after.status, 401);
    assert.deepEqual(after.body, UNAUTHENTICATED);
  });

  it('rotation: a second token works, revoking the first leaves it valid, revoking all ends both', async () => {
    t = await startTestServer();
    const { token: first } = await t.createAgent('codex-a');
    const issued = await t.admin('POST', '/admin/agents/codex-a/tokens');
    assert.equal(issued.status, 201);
    const second = issued.body as { token: string; credentialId: string };
    const status = async (token: string): Promise<number> => (await t.api('GET', '/api/v1/spaces', { token })).status;

    assert.deepEqual([await status(first.token), await status(second.token)], [200, 200]);

    await t.admin('POST', '/admin/agents/codex-a/tokens/revoke', { credentialId: first.credentialId });
    assert.deepEqual([await status(first.token), await status(second.token)], [401, 200]);

    const all = await t.admin('POST', '/admin/agents/codex-a/tokens/revoke', { all: true });
    assert.deepEqual(all.body, { revoked: 1 });
    assert.deepEqual([await status(first.token), await status(second.token)], [401, 401]);
  });

  it('answers a missing header, a wrong scheme and an unknown token with the same 401', async () => {
    t = await startTestServer();
    const { token } = await t.createAgent('codex-a');
    const replies = [
      await t.api('GET', '/api/v1/spaces'),
      await t.api('GET', '/api/v1/spaces', { headers: { authorization: `Basic ${token.token}` } }),
      await t.api('GET', '/api/v1/spaces', { headers: { authorization: `Token ${token.token}` } }),
      await t.api('GET', '/api/v1/spaces', { headers: { authorization: 'Bearer' } }),
      await t.api('GET', '/api/v1/spaces', { token: generateToken().token }),
      await t.api('GET', '/api/v1/spaces', { token: 'not-a-token' }),
      await t.api('GET', `/api/v1/spaces?token=${token.token}`),
    ];
    for (const reply of replies) {
      assert.equal(reply.status, 401);
      assert.deepEqual(reply.body, UNAUTHENTICATED);
    }
    assert.equal(new Set(replies.map((reply) => reply.text)).size, 1);
  });

  it('lists only the spaces granted to the caller, and follows grant changes at once', async () => {
    t = await startTestServer();
    const manual = await t.createSpace('manual');
    const priv = await t.createSpace('private');
    await t.createSpace('archive');
    const codex = await t.createAgent('codex-a', { space: 'manual', role: 'write' });
    const claude = await t.createAgent('claude-b', { space: 'private', role: 'read' });
    const spaces = async (token: string): Promise<unknown> => {
      const reply = await t.api('GET', '/api/v1/spaces', { token });
      assert.equal(reply.status, 200);
      return reply.body;
    };

    // Two agents do not see each other's spaces, and nobody sees the ungranted one.
    assert.deepEqual(await spaces(codex.token.token), { spaces: [{ id: manual, name: 'manual', role: 'write' }] });
    assert.deepEqual(await spaces(claude.token.token), { spaces: [{ id: priv, name: 'private', role: 'read' }] });

    await t.admin('PUT', '/admin/agents/codex-a/grants', { space: 'private', role: 'read' });
    assert.deepEqual(await spaces(codex.token.token), {
      spaces: [
        { id: manual, name: 'manual', role: 'write' },
        { id: priv, name: 'private', role: 'read' },
      ],
    });

    await t.admin('PUT', '/admin/agents/codex-a/grants', { space: 'manual', role: null });
    assert.deepEqual(await spaces(codex.token.token), { spaces: [{ id: priv, name: 'private', role: 'read' }] });
    assert.deepEqual(await spaces(claude.token.token), { spaces: [{ id: priv, name: 'private', role: 'read' }] });

    await t.admin('PATCH', '/admin/spaces/private', { name: 'notes' });
    assert.deepEqual(await spaces(claude.token.token), { spaces: [{ id: priv, name: 'notes', role: 'read' }] });
  });

  it('serves meta and the health probes without authentication, and they give nothing away', async () => {
    t = await startTestServer();
    const meta = await t.api('GET', '/api/v1/meta');
    assert.equal(meta.status, 200);
    assert.deepEqual(meta.body, { serverVersion: SERVER_VERSION, minCliVersion: MIN_CLI_VERSION, capabilities: ['tags', 'relations', 'graph'] });
    assert.match(SERVER_VERSION, /^\d+\.\d+\.\d+/);

    for (const path of ['/healthz', '/readyz']) {
      const reply = await t.api('GET', path);
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.body, { status: 'ok' });
      assert.ok(!reply.text.includes(t.dataDir));
    }
    assert.equal((await t.api('POST', '/healthz')).status, 404);
  });

  it('writes one access-log line per request, without tokens or query strings', async () => {
    t = await startTestServer();
    await t.createSpace('manual');
    const { agent, token } = await t.createAgent('codex-a', { space: 'manual', role: 'read' });
    t.logs.length = 0;

    await t.api('GET', '/api/v1/spaces?q=private-search-words', { token: token.token });
    await t.api('GET', '/api/v1/spaces?q=private-search-words');
    await t.api('GET', '/api/v1/no-such-thing/private-path-words');
    await t.admin('GET', '/admin/agents/codex-a');

    const entries = t.logs.map((line) => JSON.parse(line) as Record<string, string | number>);
    assert.deepEqual(
      entries.map(({ method, route, status, agent: who, via }) => ({ method, route, status, agent: who, via })),
      [
        { method: 'GET', route: '/api/v1/spaces', status: 200, agent: agent.id, via: 'api' },
        { method: 'GET', route: '/api/v1/spaces', status: 401, agent: undefined, via: 'api' },
        { method: 'GET', route: '(unmatched)', status: 404, agent: undefined, via: 'api' },
        { method: 'GET', route: '/admin/agents/:agent', status: 200, agent: undefined, via: 'admin' },
      ],
    );
    for (const entry of entries) {
      assert.equal(typeof entry.ms, 'number');
      assert.match(String(entry.at), /^\d{4}-\d\d-\d\dT/);
    }
    const everything = t.logs.join('\n');
    assert.ok(!everything.includes(token.token));
    assert.ok(!everything.includes('lwk_'));
    assert.ok(!everything.includes('private-search-words'));
    assert.ok(!everything.includes('private-path-words'));
    assert.deepEqual(t.errors, []);
  });

  it('reports an unexpected failure as a bare 500 and sends the stack to the error sink', async () => {
    t = await startTestServer();
    const { token } = await t.createAgent('codex-a');
    const other = openDatabase({ path: dataLayout(t.dataDir).dbPath });
    try {
      other.exec('ALTER TABLE space_grants RENAME TO space_grants_gone');
    } finally {
      other.close();
    }

    const reply = await t.api('GET', '/api/v1/spaces', { token: token.token });
    assert.equal(reply.status, 500);
    assert.deepEqual(reply.body, { code: 'internal', message: 'Internal error', retryable: false });
    assert.equal(t.errors.length, 1);
    assert.match(t.errors[0]!, /space_grants/);
    assert.match(t.errors[0]!, /\n\s+at /);
    assert.ok(!t.errors[0]!.includes(token.token));
  });
});
