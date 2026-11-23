import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { main, type CliIo } from '../src/cli/main.ts';
import { dataLayout } from '../src/config.ts';
import { loadMigrations } from '../src/db/migrate.ts';
import { initDataDir, startServer, type RunningServer } from '../src/server.ts';
import { SERVER_VERSION } from '../src/version.ts';
import { call, makeTempDir, modeOf, type TempDir } from './support.ts';

const BIN = join(import.meta.dirname, '..', 'src', 'bin.ts');
const TOKEN_LINE = /^lwk_[A-Za-z0-9_-]{43}\n$/;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

interface Capture {
  io: CliIo;
  result(code: number): Run;
  stdout(): string;
}

function capture(env: Record<string, string> = {}, shutdown?: AbortSignal): Capture {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: { write: (text: string) => void (stdout += text) },
      stderr: { write: (text: string) => void (stderr += text) },
      env,
      ...(shutdown ? { shutdown } : {}),
    },
    result: (code) => ({ code, stdout, stderr }),
    stdout: () => stdout,
  };
}

/** Runs the CLI in-process, the way `bin.ts` does, and collects what it printed. */
async function cli(args: string[], env: Record<string, string> = {}): Promise<Run> {
  const captured = capture(env);
  return captured.result(await main(args, captured.io));
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('CLI usage', () => {
  it('prints help and the version', async () => {
    for (const args of [['--help'], ['-h'], ['admin', 'space', 'create', '--help']]) {
      const run = await cli(args);
      assert.equal(run.code, 0);
      assert.match(run.stdout, /^Usage: llmwiki-server <command>/);
      assert.match(run.stdout, /admin grant set AGENT --space S --role read\|write\|none/);
      assert.equal(run.stderr, '');
    }
    assert.deepEqual(await cli(['--version']), { code: 0, stdout: `${SERVER_VERSION}\n`, stderr: '' });
  });

  it('exits with 2 and a short usage text for a wrong command line', async () => {
    const data = ['--data', '/nonexistent/llmwiki'];
    const cases: Array<[string[], RegExp]> = [
      [[], /a command is required/],
      [['bogus'], /unknown command "bogus"/],
      [['admin'], /unknown command "admin"/],
      [['admin', 'space'], /unknown command/],
      [['admin', 'space', 'destroy', 'manual', ...data], /unknown command/],
      [['init'], /--data DIR or set LLMWIKI_DATA_DIR/],
      [['start'], /--data DIR or set LLMWIKI_DATA_DIR/],
      [['admin', 'space', 'list'], /--data DIR or set LLMWIKI_DATA_DIR/],
      [['init', 'extra', ...data], /unexpected argument "extra"/],
      [['init', '--nope', ...data], /Unknown option '--nope'/],
      [['init', '--data'], /--data/],
      [['start', '--port', 'http', ...data], /--port must be a whole number up to 65535/],
      [['start', '--port', '70000', ...data], /--port must be a whole number/],
      [['admin', 'space', 'create', ...data], /needs NAME/],
      [['admin', 'space', 'create', 'manual', 'private', ...data], /unexpected argument "private"/],
      [['admin', 'space', 'create', 'manual', '--quota', 'lots', ...data], /--quota must be a whole number/],
      [['admin', 'space', 'list', '--quota', '5', ...data], /--quota cannot be used with "admin space list"/],
      [['admin', 'space', 'rename', 'manual', ...data], /needs NEW/],
      [['admin', 'agent', 'create', ...data], /needs NAME/],
      [['admin', 'agent', 'create', 'codex-a', '--space', 'manual', ...data], /--space and --role must be given together/],
      [['admin', 'agent', 'create', 'codex-a', '--role', 'read', ...data], /--space and --role must be given together/],
      [['admin', 'agent', 'create', 'codex-a', '--space', 'manual', '--role', 'none', ...data], /--role must be one of: read, write$/m],
      [['admin', 'agent', 'show', ...data], /needs NAME/],
      [['admin', 'token', 'issue', ...data], /needs AGENT/],
      [['admin', 'token', 'revoke', 'codex-a', ...data], /exactly one of --credential ID or --all/],
      [['admin', 'token', 'revoke', 'codex-a', '--credential', 'c_1', '--all', ...data], /exactly one of/],
      [['admin', 'grant', 'set', 'codex-a', '--role', 'read', ...data], /--space is required/],
      [['admin', 'grant', 'set', 'codex-a', '--space', 'manual', ...data], /--role must be one of: read, write, none/],
      [['admin', 'grant', 'set', 'codex-a', '--space', 'manual', '--role', 'admin', ...data], /--role must be one of/],
    ];
    for (const [args, message] of cases) {
      const run = await cli(args);
      const label = `llmwiki-server ${args.join(' ')}`;
      assert.equal(run.code, 2, label);
      assert.equal(run.stdout, '', label);
      assert.match(run.stderr, /^error: /, label);
      assert.match(run.stderr, message, label);
      assert.match(run.stderr, /\nUsage: llmwiki-server <command>/, label);
    }
  });

  it('reports a wrong command line as one JSON line when JSON was asked for', async () => {
    const data = ['--data', '/nonexistent/llmwiki'];
    const cases: Array<[string[], RegExp]> = [
      [['init', '--json', ...data], /--json cannot be used with "init"/],
      [['admin', 'space', 'create', '--json', ...data], /needs NAME/],
      [['admin', 'bogus', '--json'], /unknown command/],
    ];
    for (const [args, message] of cases) {
      const run = await cli(args);
      const label = `llmwiki-server ${args.join(' ')}`;
      assert.equal(run.code, 2, label);
      assert.equal(run.stdout, '', label);
      assert.equal(run.stderr.trimEnd().split('\n').length, 1, label);
      const body = JSON.parse(run.stderr);
      assert.deepEqual([body.code, body.retryable], ['usage', false], label);
      assert.match(body.message, message, label);
    }
    // An operation that fails, as opposed to a command that was wrong.
    const down = await cli(['admin', 'space', 'list', '--json', ...data]);
    assert.equal(down.code, 1);
    assert.equal(JSON.parse(down.stderr).code, 'server_not_running');
  });
});

describe('CLI init and start', () => {
  let temp: TempDir;
  beforeEach(() => {
    temp = makeTempDir();
  });
  afterEach(() => temp.remove());

  it('init creates the data directory, is idempotent and keeps data', async () => {
    const version = loadMigrations().length;
    const dataDir = dataLayout(temp.dataDir).dataDir;
    assert.deepEqual(await cli(['init', '--data', temp.dataDir]), {
      code: 0,
      stdout: `Initialised ${dataDir} (schema version ${version})\n`,
      stderr: '',
    });
    assert.equal(modeOf(temp.dataDir), 0o700);

    let server = await startServer({ dataDir: temp.dataDir, port: 0 });
    assert.equal((await cli(['admin', 'space', 'create', 'manual', '--data', temp.dataDir])).code, 0);
    await server.close();

    // The environment variable stands in for --data.
    assert.deepEqual(await cli(['init'], { LLMWIKI_DATA_DIR: temp.dataDir }), {
      code: 0,
      stdout: `${dataDir} is up to date (schema version ${version})\n`,
      stderr: '',
    });

    server = await startServer({ dataDir: temp.dataDir, port: 0 });
    try {
      const listed = await cli(['admin', 'space', 'list', '--json'], { LLMWIKI_DATA_DIR: temp.dataDir });
      assert.deepEqual(
        (JSON.parse(listed.stdout) as { spaces: Array<{ name: string }> }).spaces.map((space) => space.name),
        ['manual'],
      );
    } finally {
      await server.close();
    }
  });

  it('start refuses a directory that was not initialised', async () => {
    const run = await cli(['start', '--data', temp.dataDir, '--port', '0']);
    assert.equal(run.code, 1);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /^error: There is no database in .*llmwiki-server init --data .* \(not_initialized\)\n$/);
    assert.equal(existsSync(temp.dataDir), false);
  });

  it('start serves in the foreground until it is told to stop', async () => {
    await initDataDir({ dataDir: temp.dataDir });
    const stop = new AbortController();
    const captured = capture({}, stop.signal);
    const exit = main(['start', '--data', temp.dataDir, '--port', '0'], captured.io);

    await waitFor(() => captured.stdout().includes('"Server started"'), 'the server to start');
    const started = JSON.parse(captured.stdout().split('\n')[0]!) as { port: number; adminSocket: string };
    assert.equal((await call({ port: started.port }, 'GET', '/healthz')).status, 200);
    assert.equal((await cli(['admin', 'space', 'create', 'manual', '--data', temp.dataDir])).code, 0);

    stop.abort();
    const run = captured.result(await exit);
    assert.equal(run.code, 0);
    assert.equal(run.stderr, '');
    assert.equal(existsSync(started.adminSocket), false);
    // Everything on stdout is a JSON line: notices and the access log.
    const lines = run.stdout.trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(lines.some((line) => line.route === '/healthz' && line.status === 200));
    assert.ok(lines.some((line) => line.route === '/admin/spaces' && line.via === 'admin'));
    assert.equal(lines.at(-1)!.msg, 'Server stopped');
  });

  it('the installed entry point runs without warnings and stops cleanly on SIGTERM', async () => {
    // No inherited flags: the entry point itself has to keep the SQLite warning quiet.
    const init = spawnSync(process.execPath, [BIN, 'init', '--data', temp.dataDir], { encoding: 'utf8' });
    assert.equal(init.stderr, '');
    assert.equal(init.status, 0);
    assert.match(init.stdout, /^Initialised /);

    const child = spawn(process.execPath, [BIN, 'start', '--data', temp.dataDir, '--port', '0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    try {
      await waitFor(() => stdout.includes('"Server started"') || child.exitCode !== null, 'the server to start');
      const { port } = JSON.parse(stdout.split('\n')[0]!) as { port: number };
      assert.equal((await call({ port }, 'GET', '/readyz')).status, 200);

      const created = spawnSync(process.execPath, [BIN, 'admin', 'space', 'create', 'manual', '--data', temp.dataDir], {
        encoding: 'utf8',
      });
      assert.equal(created.stderr, '');
      assert.match(created.stdout, /^Created space manual \(s_[0-9a-z]{16}\)\n$/);

      child.kill('SIGTERM');
      assert.equal(await exited, 0);
    } finally {
      child.kill('SIGKILL');
    }
    assert.equal(stderr, '');
    assert.equal(existsSync(dataLayout(temp.dataDir).adminSocketPath), false);

    const usage = spawnSync(process.execPath, [BIN, 'bogus'], { encoding: 'utf8' });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /^error: unknown command "bogus"/);
  });
});

describe('CLI admin commands', () => {
  let temp: TempDir;
  let server: RunningServer;
  let data: string[];

  beforeEach(async () => {
    temp = makeTempDir();
    await initDataDir({ dataDir: temp.dataDir });
    server = await startServer({ dataDir: temp.dataDir, port: 0 });
    data = ['--data', temp.dataDir];
  });

  afterEach(async () => {
    await server.close();
    temp.remove();
  });

  const admin = (...args: string[]): Promise<Run> => cli(['admin', ...args, ...data]);
  const spacesOf = async (token: string): Promise<{ status: number; names: string[] }> => {
    const reply = await call({ port: server.port }, 'GET', '/api/v1/spaces', { token });
    const spaces = (reply.body as { spaces?: Array<{ name: string; role: string }> }).spaces ?? [];
    return { status: reply.status, names: spaces.map((space) => `${space.name}:${space.role}`) };
  };

  it('says that the server is not running when the socket is missing', async () => {
    await server.close();
    for (const args of [['space', 'list'], ['agent', 'create', 'codex-a'], ['token', 'revoke', 'codex-a', '--all']]) {
      const run = await admin(...args);
      assert.equal(run.code, 1);
      assert.equal(run.stdout, '');
      assert.match(run.stderr, /^error: The server is not running for this data directory .* \(server_not_running\)\n$/);
    }
    // The same answer when the data directory does not exist at all.
    const nowhere = await cli(['admin', 'space', 'list', '--data', join(temp.root, 'missing')]);
    assert.equal(nowhere.code, 1);
    assert.match(nowhere.stderr, /\(server_not_running\)/);
  });

  it('manages spaces', async () => {
    const created = await admin('space', 'create', 'Manual', '--quota', '4096');
    assert.equal(created.code, 0);
    assert.match(created.stdout, /^Created space manual \(s_[0-9a-z]{16}\)\n$/);
    assert.equal((await admin('space', 'create', 'private')).code, 0);

    const listed = await admin('space', 'list');
    assert.equal(listed.code, 0);
    const [header, ...rows] = listed.stdout.trimEnd().split('\n');
    assert.match(header!, /^NAME\s+ID\s+QUOTA\s+USED$/);
    assert.match(rows[0]!, /^manual\s+s_[0-9a-z]{16}\s+4096\s+0$/);
    assert.match(rows[1]!, /^private\s+s_[0-9a-z]{16}\s+unlimited\s+0$/);

    const renamed = await admin('space', 'rename', 'manual', 'handbook');
    assert.match(renamed.stdout, /^Renamed space manual to handbook \(s_[0-9a-z]{16}\)\n$/);
    const json = await admin('space', 'list', '--json');
    assert.deepEqual(
      (JSON.parse(json.stdout) as { spaces: Array<{ name: string }> }).spaces.map((space) => space.name),
      ['handbook', 'private'],
    );

    // Names are not limited to ASCII, and they travel in the URL path of the admin request.
    assert.equal((await admin('space', 'create', '\u7b14\u8bb0')).stdout.startsWith('Created space \u7b14\u8bb0 ('), true);
    assert.match((await admin('space', 'rename', '\u7b14\u8bb0', 'notes')).stdout, /^Renamed space \u7b14\u8bb0 to notes /);
  });

  it('reports a failed operation with its code and exits with 1', async () => {
    await admin('space', 'create', 'manual');
    const duplicate = await admin('space', 'create', 'manual');
    assert.deepEqual(duplicate, {
      code: 1,
      stdout: '',
      stderr: 'error: A space named "manual" already exists (conflict)\n',
    });
    assert.match((await admin('space', 'create', 'all')).stderr, /\(invalid_request\)\n$/);
    assert.match((await admin('space', 'rename', 'nowhere', 'somewhere')).stderr, /^error: No such space: nowhere \(not_found\)\n$/);
    assert.match((await admin('agent', 'show', 'nobody')).stderr, /\(not_found\)\n$/);
    assert.match((await admin('grant', 'set', 'nobody', '--space', 'manual', '--role', 'read')).stderr, /\(not_found\)\n$/);
  });

  it('agent create prints the token once on stdout and the rest on stderr', async () => {
    await admin('space', 'create', 'manual');
    const run = await admin('agent', 'create', 'codex-a', '--owner', 'platform team', '--space', 'manual', '--role', 'write');
    assert.equal(run.code, 0);
    assert.match(run.stdout, TOKEN_LINE);
    assert.match(run.stderr, /^Created agent codex-a \(a_[0-9a-z]{16}\), credential c_[0-9a-z]{16}\nGranted write on manual\n/);
    assert.match(run.stderr, /This token will not be shown again/);
    assert.ok(!run.stderr.includes('lwk_'));
    assert.deepEqual(await spacesOf(run.stdout.trim()), { status: 200, names: ['manual:write'] });

    const shown = await admin('agent', 'show', 'codex-a');
    assert.match(shown.stdout, /^Name: +codex-a\nId: +a_[0-9a-z]{16}\nOwner: +platform team\n/);
    assert.match(shown.stdout, /\nGrants:\n {2}manual {2}write\nCredentials:\n {2}c_[0-9a-z]{16} {2}active /);
    assert.ok(!shown.stdout.includes('lwk_'));

    const listed = await admin('agent', 'list');
    assert.match(listed.stdout, /^NAME\s+ID\s+OWNER\s+GRANTS\s+ACTIVE TOKENS\ncodex-a\s+a_[0-9a-z]{16}\s+platform team\s+manual:write\s+1\n$/);
  });

  it('agent create --token-file writes a 0600 file and prints no token', async () => {
    await admin('space', 'create', 'manual');
    const file = join(temp.root, 'codex-a.token');
    const run = await admin('agent', 'create', 'codex-a', '--space', 'manual', '--role', 'read', '--token-file', file);
    assert.equal(run.code, 0);
    assert.equal(run.stderr, '');
    assert.match(run.stdout, /^Created agent codex-a \(a_[0-9a-z]{16}\), credential c_[0-9a-z]{16}\nGranted read on manual\nToken written to /);
    assert.ok(run.stdout.includes(file));
    assert.ok(!run.stdout.includes('lwk_'));

    assert.equal(modeOf(file), 0o600);
    const written = readFileSync(file, 'utf8');
    assert.match(written, TOKEN_LINE);
    assert.deepEqual(await spacesOf(written.trim()), { status: 200, names: ['manual:read'] });
  });

  it('refuses to overwrite an existing token file, before anything is created', async () => {
    const file = join(temp.root, 'existing.token');
    writeFileSync(file, 'keep me\n', { mode: 0o644 });

    const create = await admin('agent', 'create', 'codex-a', '--token-file', file);
    assert.equal(create.code, 1);
    assert.equal(create.stdout, '');
    assert.match(create.stderr, /^error: .*existing\.token already exists and will not be overwritten.* \(token_file\)\n$/);
    assert.equal(readFileSync(file, 'utf8'), 'keep me\n');
    assert.match((await admin('agent', 'show', 'codex-a')).stderr, /\(not_found\)/);

    await admin('agent', 'create', 'codex-a', '--token-file', join(temp.root, 'first.token'));
    const issue = await admin('token', 'issue', 'codex-a', '--token-file', file);
    assert.equal(issue.code, 1);
    assert.match(issue.stderr, /\(token_file\)\n$/);
    assert.equal(readFileSync(file, 'utf8'), 'keep me\n');
    const shown = JSON.parse((await admin('agent', 'show', 'codex-a', '--json')).stdout) as { credentials: unknown[] };
    assert.equal(shown.credentials.length, 1);
  });

  it('removes the token file it claimed when the server rejects the request', async () => {
    const file = join(temp.root, 'rejected.token');
    const run = await admin('agent', 'create', 'two words', '--token-file', file);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /\(invalid_request\)\n$/);
    assert.equal(existsSync(file), false);

    const unknown = await admin('token', 'issue', 'nobody', '--token-file', file);
    assert.match(unknown.stderr, /\(not_found\)\n$/);
    assert.equal(existsSync(file), false);
  });

  it('--json prints the raw response, with the token only when no token file takes it', async () => {
    const plain = await admin('agent', 'create', 'codex-a', '--json');
    assert.equal(plain.code, 0);
    const response = JSON.parse(plain.stdout) as { agent: { name: string }; token: { token: string; credentialId: string } };
    assert.equal(response.agent.name, 'codex-a');
    assert.match(response.token.token, /^lwk_/);
    assert.match(plain.stderr, /^This token will not be shown again/);

    const file = join(temp.root, 'claude-b.token');
    const toFile = await admin('agent', 'create', 'claude-b', '--json', '--token-file', file);
    assert.equal(toFile.code, 0);
    assert.equal(toFile.stderr, '');
    assert.ok(!toFile.stdout.includes('lwk_'));
    const redacted = JSON.parse(toFile.stdout) as { agent: { name: string }; token: Record<string, string>; tokenFile: string };
    assert.equal(redacted.agent.name, 'claude-b');
    assert.deepEqual(Object.keys(redacted.token).sort(), ['agentId', 'credentialId']);
    assert.equal(redacted.tokenFile, file);
    assert.match(readFileSync(file, 'utf8'), TOKEN_LINE);
  });

  it('rotates tokens: issue a second one, revoke the first, then revoke all', async () => {
    const first = (await admin('agent', 'create', 'codex-a')).stdout.trim();
    const shown = JSON.parse((await admin('agent', 'show', 'codex-a', '--json')).stdout) as { credentials: Array<{ id: string }> };
    const firstCredential = shown.credentials[0]!.id;

    const issued = await admin('token', 'issue', 'codex-a');
    assert.equal(issued.code, 0);
    assert.match(issued.stdout, TOKEN_LINE);
    assert.match(issued.stderr, /^Issued credential c_[0-9a-z]{16} for agent codex-a\nThis token will not be shown again/);
    const second = issued.stdout.trim();
    assert.notEqual(second, first);
    assert.deepEqual([(await spacesOf(first)).status, (await spacesOf(second)).status], [200, 200]);

    const one = await admin('token', 'revoke', 'codex-a', '--credential', firstCredential);
    assert.deepEqual(one, { code: 0, stdout: 'Revoked 1 credential of agent codex-a\n', stderr: '' });
    assert.deepEqual([(await spacesOf(first)).status, (await spacesOf(second)).status], [401, 200]);

    const file = join(temp.root, 'third.token');
    assert.equal((await admin('token', 'issue', 'codex-a', '--token-file', file)).code, 0);
    assert.equal(modeOf(file), 0o600);
    const third = readFileSync(file, 'utf8').trim();
    assert.equal((await spacesOf(third)).status, 200);

    const all = await admin('token', 'revoke', 'codex-a', '--all');
    assert.deepEqual(all, { code: 0, stdout: 'Revoked 2 credentials of agent codex-a\n', stderr: '' });
    assert.deepEqual([(await spacesOf(second)).status, (await spacesOf(third)).status], [401, 401]);
    assert.equal((await admin('token', 'revoke', 'codex-a', '--all')).stdout, 'Nothing to revoke for agent codex-a\n');
    assert.deepEqual(JSON.parse((await admin('token', 'revoke', 'codex-a', '--all', '--json')).stdout), { revoked: 0 });
  });

  it('sets and removes grants', async () => {
    await admin('space', 'create', 'manual');
    const token = (await admin('agent', 'create', 'codex-a')).stdout.trim();
    assert.deepEqual(await spacesOf(token), { status: 200, names: [] });

    const read = await admin('grant', 'set', 'codex-a', '--space', 'manual', '--role', 'read');
    assert.deepEqual(read, { code: 0, stdout: 'Agent codex-a has read access to manual\n', stderr: '' });
    assert.deepEqual((await spacesOf(token)).names, ['manual:read']);

    await admin('grant', 'set', 'codex-a', '--space', 'manual', '--role', 'write');
    assert.deepEqual((await spacesOf(token)).names, ['manual:write']);

    const none = await admin('grant', 'set', 'codex-a', '--space', 'manual', '--role', 'none');
    assert.deepEqual(none, { code: 0, stdout: 'Agent codex-a has no access to manual\n', stderr: '' });
    assert.deepEqual((await spacesOf(token)).names, []);
  });
});
