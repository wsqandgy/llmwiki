/**
 * scripts/setup-agent.sh, run for real against a real server, with a home directory made
 * for the test: what the script installs, links, saves and tells the reader all lands there.
 */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { makeTempDir, modeOf, startTestServer, type TempDir, type TestServer } from '../../packages/server/test/support.ts';
import { REPO, baseEnv, esc, exec, executable, skip, type Run } from './setup-support.ts';

const SCRIPT = join(REPO, 'scripts/setup-agent.sh');
const SKILL = readFileSync(join(REPO, 'skills/llmwiki-skill/SKILL.md'), 'utf8');

describe('setup script for the machine of an agent', { skip }, () => {
  let server: TestServer;
  let temp: TempDir;
  let home: string;
  let url: string;
  let token: string;
  let tokenFile: string;
  let env: Record<string, string | undefined>;

  /** A home directory, with its own bin directory on the PATH. */
  const envFor = (homeDir: string, path = `${join(homeDir, '.local/bin')}:${dirname(process.execPath)}:/usr/bin:/bin`): Record<string, string | undefined> =>
    baseEnv({ HOME: homeDir, PATH: path });
  const run = (...args: string[]): Promise<Run> => exec('bash', [SCRIPT, ...args], env, temp.root);

  before(async () => {
    server = await startTestServer();
    await server.createSpace('manual');
    token = (await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token;
    url = `http://127.0.0.1:${server.server.port}`;

    temp = makeTempDir();
    home = join(temp.root, 'home');
    // Codex is installed here; Claude Code is not.
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    tokenFile = join(temp.root, 'codex-a.token');
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    env = envFor(home);
  });

  after(async () => {
    await server.stop();
    temp.remove();
  });

  it('changes nothing on a dry run', async () => {
    const dry = await run('--url', url, '--token-file', tokenFile, '--dry-run');
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /^Dry run: nothing is changed\./);
    assert.match(dry.stdout, /\(Dry run\. A real run would end with this:\)/);
    assert.deepEqual(readdirSync(home).sort(), ['.codex', '.local']);
    assert.deepEqual(readdirSync(join(home, '.local')), ['bin']);
    assert.deepEqual(readdirSync(join(home, '.codex')), []);
  });

  it('installs the command, logs in, and installs the skill for the agent it finds', async () => {
    const first = await run('--url', url, '--token-file', tokenFile);
    assert.equal(first.code, 0, first.stderr + first.stdout);
    assert.ok(!first.stdout.includes(token) && !first.stderr.includes(token));

    // The command line and what it needs, and no server.
    const prefix = join(home, '.local/share/llmwiki');
    assert.deepEqual(readdirSync(join(prefix, 'packages')).sort(), ['cli', 'contracts']);
    assert.deepEqual(readdirSync(join(prefix, 'packages/cli')).sort(), ['package.json', 'src']);
    assert.deepEqual(readdirSync(join(prefix, 'bin')), ['llmwiki']);
    assert.equal(readlinkSync(join(home, '.local/bin/llmwiki')), join(prefix, 'bin/llmwiki'));

    // The login, in the command line's own file.
    const config = join(home, '.config/llmwiki/config.json');
    assert.equal(modeOf(config), 0o600);
    assert.equal((JSON.parse(readFileSync(config, 'utf8')) as { url: string }).url, url);
    assert.match(first.stdout, new RegExp(`Login: {3}logged in to ${esc(url)}\\.`));

    // The skill, for Codex only.
    assert.equal(readFileSync(join(home, '.codex/skills/llmwiki-skill/SKILL.md'), 'utf8'), SKILL);
    assert.ok(!existsSync(join(home, '.claude')));
    assert.match(first.stdout, /Skill: {3}installed for codex\./);
    assert.doesNotMatch(first.stdout, /Before anything else/);

    // What an agent would do next: the command by its name, found on the PATH.
    const listed = await exec('llmwiki', ['spaces', 'list', '--json'], env, temp.root);
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual((JSON.parse(listed.stdout) as { spaces: Array<{ name: string; role: string }> }).spaces.map(({ name, role }) => [name, role]), [['manual', 'write']]);
  });

  it('can be run again: keeps the login, and brings a changed skill back in line', async () => {
    const skill = join(home, '.codex/skills/llmwiki-skill/SKILL.md');
    const same = await run();
    assert.equal(same.code, 0, same.stderr + same.stdout);
    assert.match(same.stdout, /The skill for codex is up to date/);
    assert.match(same.stdout, /Login: {3}the login saved earlier still works; left as it is/);

    appendFileSync(skill, '\nA line somebody added.\n');
    const changed = await run('--agent', 'codex', '--agent', 'claude-code');
    assert.equal(changed.code, 0, changed.stderr + changed.stdout);
    assert.match(changed.stdout, /Replaced the skill for codex, which differed from the one that ships with this version/);
    assert.equal(readFileSync(skill, 'utf8'), SKILL);
    // Asked for by name, the skill is installed for an agent that is not here yet.
    assert.equal(readFileSync(join(home, '.claude/skills/llmwiki-skill/SKILL.md'), 'utf8'), SKILL);
    assert.match(changed.stdout, /Skill: {3}installed for codex, claude-code\./);

    const without = await run('--no-skill');
    assert.equal(without.code, 0, without.stderr);
    assert.match(without.stdout, /Skill: {3}not installed \(--no-skill\)/);
  });

  it('says so when the token is not accepted, and keeps the login that works', async () => {
    const bad = join(temp.root, 'bad.token');
    writeFileSync(bad, `${token.slice(0, -4)}AAAA\n`);
    const refused = await run('--url', url, '--token-file', bad);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /rejected this token; nothing was saved/);
    assert.match(refused.stderr, /logging in did not work; the reason is above\. The command line is installed/);
    const listed = await exec('llmwiki', ['spaces', 'list'], env, temp.root);
    assert.equal(listed.code, 0, listed.stderr);

    // Plain HTTP to another machine: the command line refuses before it sends anything.
    const plain = await run('--url', 'http://kb.example.com', '--token-file', tokenFile);
    assert.equal(plain.code, 1);
    assert.match(plain.stderr, /refusing to send the access token/);
  });

  it('tells the reader when the command is not on the PATH, and what to add', async () => {
    // Where the node of this test is in /usr/local/bin, the script would pick that directory.
    if (dirname(process.execPath) === '/usr/local/bin') return;
    const other = join(temp.root, 'home2');
    mkdirSync(other);
    const bare = await exec('bash', [SCRIPT, '--url', url, '--token-file', tokenFile, '--space', 'manual'], envFor(other, `${dirname(process.execPath)}:/usr/bin:/bin`), temp.root);
    assert.equal(bare.code, 0, bare.stderr + bare.stdout);
    const link = join(other, '.local/bin/llmwiki');
    assert.equal(readlinkSync(link), join(other, '.local/share/llmwiki/bin/llmwiki'));
    assert.match(bare.stdout, new RegExp(`Before anything else:\\n {2}- ${esc(join(other, '.local/bin'))} is not on your PATH`));
    assert.match(bare.stdout, new RegExp(`export PATH=${esc(join(other, '.local/bin'))}:\\$PATH`));
    // Until then, the commands it names are given in full.
    assert.match(bare.stdout, new RegExp(`Or run the commands yourself: ${esc(join(other, '.local/share/llmwiki/bin/llmwiki'))} --help`));
    assert.match(bare.stdout, /Default space: manual/);
    // No agent on this machine: nothing to install the skill for, and the script says how.
    assert.match(bare.stdout, /Skill: {3}not installed: neither ~\/\.codex nor ~\/\.claude is here/);
    assert.ok(!existsSync(join(other, '.codex')));
  });

  it('leaves alone a command of the same name, and a server installed in the same place', async () => {
    // Somebody else's "llmwiki" in the directory the link would go to.
    const bin = join(temp.root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'llmwiki'), '#!/bin/sh\n');
    const foreign = await run('--bin-dir', bin, '--no-skill');
    assert.equal(foreign.code, 0, foreign.stderr + foreign.stdout);
    assert.match(foreign.stdout, /bin\/llmwiki exists and is not from this script; left as it is\./);
    assert.ok(lstatSync(join(bin, 'llmwiki')).isFile());
    assert.match(foreign.stdout, /Before anything else:\n {2}- A different "llmwiki" is at /);

    // What setup-server.sh leaves when it installs without a service manager: the server and
    // the command line side by side. Installing the command line alone there would delete
    // the server.
    const shared = join(temp.root, 'shared');
    mkdirSync(join(shared, 'packages/server'), { recursive: true });
    mkdirSync(join(shared, 'bin'));
    writeFileSync(join(shared, '.llmwiki-install'), '');
    writeFileSync(join(shared, 'packages/server/package.json'), '{}');
    executable(join(shared, 'bin/llmwiki'), `#!/bin/sh\nexec node ${JSON.stringify(join(REPO, 'packages/cli/src/bin.ts'))} "$@"\n`);
    const reused = await run('--prefix', shared, '--no-link', '--no-skill');
    assert.equal(reused.code, 0, reused.stderr + reused.stdout);
    assert.match(reused.stdout, /Using the command line installed with the server/);
    assert.ok(existsSync(join(shared, 'packages/server/package.json')));
    assert.ok(!existsSync(join(shared, 'packages/cli')));
    assert.match(reused.stdout, /Login: {3}the login saved earlier still works/);
  });

  it('refuses what makes no sense, before it installs anything', async () => {
    const fresh = join(temp.root, 'home3');
    mkdirSync(fresh);
    for (const [args, message, code] of [
      [['--url', url], /--url needs --token-file/, 1],
      [['--token-file', tokenFile], /--token-file needs --url/, 1],
      [['--url', url, '--token-file', join(temp.root, 'nowhere.token')], /there is no token file at/, 1],
      [['--space', 'manual'], /--space and --insecure-http go with --url and --token-file/, 1],
      [['--agent', 'cursor'], /--agent must be codex or claude-code/, 1],
      [['--agent', 'codex', '--no-skill'], /--agent and --no-skill cannot be used together/, 1],
      [['--bin-dir', '/x', '--no-link'], /--bin-dir and --no-link cannot be used together/, 1],
      [['--prefix', 'relative'], /--prefix must be an absolute path/, 1],
      // A directory the script did not make is not replaced.
      [['--prefix', join(home, '.codex/skills')], /was not made by this script/, 1],
      [['--frobnicate'], /unknown option --frobnicate/, 2],
    ] as const) {
      const refused = await exec('bash', [SCRIPT, ...args], envFor(fresh), temp.root);
      assert.equal(refused.code, code, args.join(' '));
      assert.match(refused.stderr, message);
    }
    assert.deepEqual(readdirSync(fresh), []);
  });
});
