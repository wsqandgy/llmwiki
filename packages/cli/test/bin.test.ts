import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CLI_VERSION } from '../src/version.ts';
import { SPACE_ID, TOKEN, makeSandbox, run, startFakeServer, type FakeServer, type Sandbox } from './support.ts';

const BIN = join(import.meta.dirname, '..', 'src', 'bin.ts');

interface Exit {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The CLI as a process of its own, as an agent starts it. This is what shows that standard
 * input is read for real and that nothing keeps the process alive once the command is done.
 */
function spawnCli(sandbox: Sandbox, argv: string[], stdin: string | 'left open' = ''): Promise<Exit> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...argv], {
      // Nothing of the caller's environment but what a process needs to start.
      env: {
        ...sandbox.env,
        HOME: sandbox.home,
        USERPROFILE: sandbox.home,
        ...(process.env['PATH'] === undefined ? {} : { PATH: process.env['PATH'] }),
        ...(process.env['SystemRoot'] === undefined ? {} : { SystemRoot: process.env['SystemRoot'] }),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`llmwiki ${argv.join(' ')} did not exit within 15 s\n${stdout}\n${stderr}`));
    }, 15_000);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (stdin !== 'left open') child.stdin.end(stdin);
  });
}

describe('the llmwiki executable', () => {
  let sandbox: Sandbox;
  let server: FakeServer;

  beforeEach(async () => {
    sandbox = makeSandbox();
    server = await startFakeServer((request) =>
      request.pathname === '/api/v1/spaces' ? { body: { spaces: [{ id: SPACE_ID, name: 'manual', role: 'write' }] } } : undefined,
    );
  });
  afterEach(async () => {
    await server.close();
    sandbox.remove();
  });

  it('prints its version and exits with 2 on a wrong command line', async () => {
    assert.deepEqual(await spawnCli(sandbox, ['--version']), { code: 0, stdout: `${CLI_VERSION}\n`, stderr: '' });
    const wrong = await spawnCli(sandbox, ['frobnicate']);
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /^error: unknown command "frobnicate"/);
  });

  it('logs in with a token piped to it, then uses the saved login, and exits when done', async () => {
    const login = await spawnCli(sandbox, ['login', '--url', server.url, '--space', 'manual'], `${TOKEN}\n`);
    assert.equal(login.code, 0, login.stderr);
    assert.match(login.stdout, /^Logged in to http:\/\/127\.0\.0\.1:\d+ /);
    assert.equal(login.stderr, '');
    assert.deepEqual(JSON.parse(readFileSync(sandbox.configPath, 'utf8')), { url: server.url, token: TOKEN, space: 'manual' });

    const spaces = await spawnCli(sandbox, ['spaces', 'list', '--json']);
    assert.equal(spaces.code, 0, spaces.stderr);
    assert.deepEqual(JSON.parse(spaces.stdout), { spaces: [{ id: SPACE_ID, name: 'manual', role: 'write' }] });
    assert.equal(server.calls().at(-1)!.headers.authorization, `Bearer ${TOKEN}`);

    // An agent harness may leave standard input open and silent; only `login` ever reads it.
    const unattended = await spawnCli(sandbox, ['spaces', 'list'], 'left open');
    assert.equal(unattended.code, 0, unattended.stderr);
    assert.match(unattended.stdout, /manual\s+write/);

    const failed = await spawnCli(sandbox, ['raw', 'list', '--space', 'nonesuch', '--json']);
    assert.equal(failed.code, 1);
    assert.equal(JSON.parse(failed.stderr).code, 'space_not_found');
  });

  it('finds the skill that ships with it next to the packages', async () => {
    // The skill is maintained separately: it may be complete, or not written yet. Either way
    // the place it is looked for is the repository's skills directory.
    const result = await run(sandbox, ['skill', 'install', '--agent', 'other', '--json']);
    if (result.code === 0) {
      const printed = JSON.parse(result.stdout);
      assert.ok(printed.files.includes('SKILL.md'));
      assert.ok(typeof printed.text === 'string' && printed.text.trim() !== '');
    } else {
      const error = JSON.parse(result.stderr);
      assert.equal(error.code, 'skill_missing');
      assert.ok(error.message.endsWith(join('skills', 'llmwiki-skill')), error.message);
    }
  });
});
