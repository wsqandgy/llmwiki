/**
 * scripts/setup-server.sh, run for real.
 *
 * Without a service manager the script is run exactly as a person would run it. For systemd
 * and Docker this machine has neither, so the commands the script calls (systemctl, useradd,
 * runuser, chown, id, docker) are stand-ins on PATH that do the part the script depends on:
 * "systemctl restart" starts what the unit file says, "docker compose up" starts a server on
 * a directory that plays the volume, and "docker compose exec" runs the command with the
 * environment of the image. What a real systemd or a real Docker would add or refuse is not
 * covered here.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { makeTempDir, modeOf, type TempDir } from '../../packages/server/test/support.ts';
import { REPO, alive, baseEnv, basePath, esc, exec, executable, freePort, skip, stopPid, type Run } from './setup-support.ts';

const SCRIPT = join(REPO, 'scripts/setup-server.sh');

async function spaces(port: number, token: string): Promise<Array<{ name: string; role: string }>> {
  const reply = await fetch(`http://127.0.0.1:${port}/api/v1/spaces`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(reply.status, 200);
  return ((await reply.json()) as { spaces: Array<{ name: string; role: string }> }).spaces.map(({ name, role }) => ({ name, role }));
}

describe('setup script: no service manager', { skip }, () => {
  let temp: TempDir;
  let port: number;
  let args: string[];
  let token: string;
  let sleeper: ChildProcess | undefined;

  const run = (...more: string[]): Promise<Run> => exec('bash', [SCRIPT, ...args, ...more], baseEnv(), temp.root);

  before(async () => {
    temp = makeTempDir();
    port = await freePort();
    args = ['--mode', 'none', '--prefix', join(temp.root, 'app'), '--data', temp.dataDir, '--port', String(port), '--token-dir', join(temp.root, 'tokens')];
  });

  after(async () => {
    sleeper?.kill();
    await stopPid(join(temp.dataDir, 'server.pid'));
    temp.remove();
  });

  it('changes nothing on a dry run', async () => {
    const dry = await run('--dry-run');
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /^Dry run: nothing is changed\./);
    assert.match(dry.stdout, /\+ start the server/);
    assert.deepEqual(readdirSync(temp.root), []);
  });

  it('installs, starts the server, and leaves a space, an agent and a token file', async () => {
    const first = await run('--space', '手册', '--agent', 'codex-a');
    assert.equal(first.code, 0, first.stderr + first.stdout);
    assert.match(first.stdout, /Created the space "手册"\.\nCreated the agent "codex-a" \(write in "手册"\)\./);
    assert.match(first.stdout, new RegExp(`LLMWiki is running at http://127\\.0\\.0\\.1:${port}\\n`));

    const tokenFile = join(temp.root, 'tokens', 'codex-a.token');
    assert.equal(modeOf(tokenFile), 0o600);
    token = readFileSync(tokenFile, 'utf8').trim();
    assert.ok(token.length >= 32);
    // The token goes into the file and nowhere else.
    assert.ok(!first.stdout.includes(token) && !first.stderr.includes(token));
    assert.deepEqual(await spaces(port, token), [{ name: '手册', role: 'write' }]);

    // What was installed is the code without its tests, and needs no package manager.
    const app = join(temp.root, 'app');
    assert.deepEqual(readdirSync(join(app, 'packages/server')).sort(), ['migrations', 'models', 'package.json', 'rules', 'src', 'web']);
    assert.equal(readlinkSync(join(app, 'node_modules/@llmwiki/contracts')), '../../packages/contracts');
    const version = await exec(join(app, 'bin/llmwiki'), ['--version'], baseEnv());
    assert.equal(version.code, 0, version.stderr);
  });

  it('can be run again: the server is replaced, nothing else changes', async () => {
    const pidFile = join(temp.dataDir, 'server.pid');
    const before = Number(readFileSync(pidFile, 'utf8'));
    const again = await run('--space', '手册', '--agent', 'codex-a');
    assert.equal(again.code, 0, again.stderr + again.stdout);
    assert.match(again.stdout, new RegExp(`Stopping the server started earlier \\(process ${before}\\)`));
    assert.match(again.stdout, /The space "手册" is there already\.\nThe agent "codex-a" is there already; no new token was issued\./);
    assert.ok(!alive(before));
    assert.notEqual(Number(readFileSync(pidFile, 'utf8')), before);
    // The token from the first run still works, and no other was written.
    assert.deepEqual(await spaces(port, token), [{ name: '手册', role: 'write' }]);
    assert.deepEqual(readdirSync(join(temp.root, 'tokens')), ['codex-a.token']);
  });

  it('never stops a process that is not its own server', async () => {
    const pidFile = join(temp.dataDir, 'server.pid');
    await stopPid(pidFile);
    // The machine was restarted, and the process id now belongs to something else.
    sleeper = spawn('sleep', ['60'], { stdio: 'ignore' });
    writeFileSync(pidFile, `${sleeper.pid}\n`);
    const again = await run('--space', '手册', '--agent', 'codex-a');
    assert.equal(again.code, 0, again.stderr + again.stdout);
    assert.doesNotMatch(again.stdout, /Stopping the server/);
    assert.ok(alive(sleeper.pid!));
    assert.deepEqual(await spaces(port, token), [{ name: '手册', role: 'write' }]);
  });

  it('refuses what it cannot do safely, before it touches anything', async () => {
    // The port belongs to the server of this test: another installation may not take it.
    const other = join(temp.root, 'other');
    const taken = await exec('bash', [SCRIPT, '--mode', 'none', '--prefix', join(other, 'app'), '--data', join(other, 'd'), '--port', String(port)], baseEnv(), temp.root);
    assert.equal(taken.code, 1);
    assert.match(taken.stderr, new RegExp(`another program is listening on 127\\.0\\.0\\.1:${port}`));
    assert.ok(!existsSync(other));

    // A directory this script did not make is not replaced.
    const foreign = await exec('bash', [SCRIPT, '--mode', 'none', '--prefix', temp.dataDir, '--data', join(other, 'd'), '--port', String(await freePort())], baseEnv(), temp.root);
    assert.equal(foreign.code, 1);
    assert.match(foreign.stderr, /was not made by this script/);

    // An existing token file is not overwritten, and the agent is not created without one.
    writeFileSync(join(temp.root, 'tokens', 'second.token'), '');
    const inTheWay = await run('--space', '手册', '--agent', 'second');
    assert.equal(inTheWay.code, 1);
    assert.match(inTheWay.stderr, /second\.token exists and will not be overwritten/);
    const shown = await exec(join(temp.root, 'app/bin/llmwiki-server'), ['admin', 'agent', 'show', 'second', '--data', temp.dataDir], baseEnv());
    assert.equal(shown.code, 1);

    for (const [bad, message, code] of [
      [['--mode', 'none', '--domain', 'kb.example.com'], /--domain cannot be used with --mode none/, 1],
      [['--mode', 'docker', '--port', '9'], /--port cannot be used with --mode docker/, 1],
      [['--mode', 'none', '--role', 'admin'], /--role must be read or write/, 1],
      [['--mode', 'none', '--agent', '../x'], /--agent is not a usable name/, 1],
      [['--mode', 'none', '--prefix', 'relative'], /--prefix must be an absolute path/, 1],
      [['--mode', 'launchd'], /--mode must be systemd, docker or none/, 1],
      [['--mode'], /--mode needs a value/, 1],
      [['--frobnicate'], /unknown option --frobnicate/, 2],
    ] as const) {
      const refused = await exec('bash', [SCRIPT, ...bad], baseEnv(), temp.root);
      assert.equal(refused.code, code, bad.join(' '));
      assert.match(refused.stderr, message);
    }
  });

  it('says why when the server does not start', async () => {
    // A data directory whose socket path is too long: the server refuses, and the script
    // passes the reason on instead of waiting.
    const long = join(temp.root, 'x'.repeat(100));
    const failed = await exec('bash', [SCRIPT, '--mode', 'none', '--prefix', join(temp.root, 'app2'), '--data', long, '--port', String(await freePort())], baseEnv(), temp.root);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /the server stopped as soon as it was started/);
    assert.match(failed.stderr, /socket_path_too_long/);
    assert.ok(!existsSync(join(long, 'server.pid')));
  });
});

/** Stand-ins for the commands only root on a Linux machine with systemd has. */
function writeRootShims(dir: string): void {
  executable(
    join(dir, 'id'),
    `#!/bin/sh
# Root, as far as the script can tell; an account exists once "useradd" made it.
if [ "$1" = "-u" ]; then echo 0; exit 0; fi
[ -f "$SHIM_STATE/account-$1" ]
`,
  );
  executable(
    join(dir, 'useradd'),
    `#!/bin/sh
echo "useradd $*" >>"$SHIM_STATE/calls"
for name in "$@"; do :; done
: >"$SHIM_STATE/account-$name"
`,
  );
  executable(
    join(dir, 'runuser'),
    `#!/bin/sh
# runuser -u NAME -- COMMAND...
[ -f "$SHIM_STATE/account-$2" ] || { echo "runuser: user $2 does not exist" >&2; exit 1; }
shift 3
exec "$@"
`,
  );
  executable(join(dir, 'chown'), `#!/bin/sh\necho "chown $*" >>"$SHIM_STATE/calls"\n`);
  executable(
    join(dir, 'systemctl'),
    `#!/bin/sh
echo "systemctl $*" >>"$SHIM_STATE/calls"
pidfile="$SHIM_STATE/service.pid"
running() { [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; }
stop() {
  if running; then
    kill "$(cat "$pidfile")"
    while running; do sleep 0.1; done
  fi
  rm -f "$pidfile"
}
case "$1 $2" in
  "is-active --quiet") running ;;
  "stop llmwiki") stop ;;
  "restart llmwiki")
    stop
    # What systemd would run: the ExecStart line of the unit file.
    line="$(sed -n 's/^ExecStart=//p' "$LLMWIKI_SYSTEMD_DIR/llmwiki.service")"
    nohup $line >>"$SHIM_STATE/service.log" 2>&1 &
    echo "$!" >"$pidfile"
    ;;
esac
`,
  );
}

describe('setup script: systemd, with stand-in system commands', { skip }, () => {
  let temp: TempDir;
  let port: number;
  let env: Record<string, string | undefined>;
  let args: string[];
  let state: string;
  let token: string;

  const calls = (): string[] => readFileSync(join(state, 'calls'), 'utf8').trim().split('\n');
  const run = (...more: string[]): Promise<Run> => exec('bash', [SCRIPT, ...args, ...more], env, temp.root);

  before(async () => {
    temp = makeTempDir();
    port = await freePort();
    state = join(temp.root, 'state');
    for (const dir of ['shims', 'state', 'systemd', 'bin']) mkdirSync(join(temp.root, dir));
    writeRootShims(join(temp.root, 'shims'));
    env = baseEnv({
      PATH: `${join(temp.root, 'shims')}:${basePath}`,
      SHIM_STATE: state,
      LLMWIKI_SYSTEMD_DIR: join(temp.root, 'systemd'),
      SUDO_UID: '501',
      SUDO_GID: '20',
    });
    args = ['--mode', 'systemd', '--prefix', join(temp.root, 'opt'), '--data', temp.dataDir, '--port', String(port), '--bin-dir', join(temp.root, 'bin'), '--token-dir', temp.root];
  });

  after(async () => {
    await stopPid(join(state, 'service.pid'));
    temp.remove();
  });

  it('creates the account, the service and the backup schedule, and starts the server', async () => {
    const first = await run('--trust-proxy', '--backup-keep', '2');
    assert.equal(first.code, 0, first.stderr + first.stdout);

    const unit = readFileSync(join(temp.root, 'systemd/llmwiki.service'), 'utf8');
    assert.match(unit, /^# Written by scripts\/setup-server\.sh.*\n# To change it.*\n\n\[Unit\]\n/);
    assert.match(unit, /^User=llmwiki$/m);
    // Node names its own script by its real path, which on macOS has /private in front.
    assert.match(unit, new RegExp(`^ExecStart=\\S+ \\S*${esc(join(temp.root, 'opt'))}/packages/server/src/bin\\.ts start --data ${esc(temp.dataDir)} --host 127\\.0\\.0\\.1 --port ${port} --trust-proxy$`, 'm'));
    assert.equal(modeOf(join(temp.root, 'systemd/llmwiki.service')), 0o644);

    const made = calls();
    assert.match(made[0]!, new RegExp(`^useradd --system --home-dir ${esc(temp.dataDir)} --shell \\S+ llmwiki$`));
    // In this order: the data belongs to the account before the server is asked to use it.
    const order = [`chown -R llmwiki ${temp.dataDir}`, 'systemctl daemon-reload', 'systemctl enable llmwiki', 'systemctl restart llmwiki', 'systemctl enable --now llmwiki-backup.timer'].map((call) => made.indexOf(call));
    assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1]!)), made.join('\n'));
    assert.ok(!made.includes('systemctl stop llmwiki'));

    // Run with sudo, the token file is handed to whoever ran it.
    const tokenFile = join(temp.root, 'my-agent.token');
    assert.ok(made.includes(`chown 501:20 ${tokenFile}`));
    assert.equal(modeOf(tokenFile), 0o600);
    token = readFileSync(tokenFile, 'utf8').trim();
    assert.ok(!first.stdout.includes(token) && !first.stderr.includes(token));
    assert.deepEqual(await spaces(port, token), [{ name: 'main', role: 'write' }]);

    for (const command of ['llmwiki-server', 'llmwiki']) {
      assert.equal(readlinkSync(join(temp.root, 'bin', command)), join(temp.root, 'opt/bin', command));
    }
    assert.match(first.stdout, new RegExp(`sudo -u llmwiki ${esc(join(temp.root, 'opt'))}/bin/llmwiki-server admin web password --data ${esc(temp.dataDir)}`));
    assert.match(first.stdout, /Backups: every day, into .*; the newest 2 are kept/);
  });

  it('takes a backup and keeps only the newest ones, leaving pre-upgrade copies alone', async () => {
    const backups = join(temp.dataDir, 'backups');
    mkdirSync(backups, { recursive: true });
    for (const [name, day] of [['backup-20200101T000000Z.db', 1], ['backup-20200102T000000Z.db', 2], ['backup-20200103T000000Z.db', 3], ['pre-upgrade-v1-20200101T000000Z.db', 1]] as const) {
      writeFileSync(join(backups, name), '');
      utimesSync(join(backups, name), new Date(2020, 0, day), new Date(2020, 0, day));
    }
    const unit = readFileSync(join(temp.root, 'systemd/llmwiki-backup.service'), 'utf8');
    assert.match(unit, /^User=llmwiki$/m);
    const helper = /^ExecStart=(\S+)$/m.exec(unit)![1]!;
    assert.equal(helper, join(temp.root, 'opt/bin/llmwiki-backup'));
    assert.match(readFileSync(join(temp.root, 'systemd/llmwiki-backup.timer'), 'utf8'), /^OnCalendar=daily$/m);

    const ran = await exec(helper, [], env);
    assert.equal(ran.code, 0, ran.stderr);
    const left = readdirSync(backups).sort();
    assert.equal(left.length, 3, left.join(' '));
    assert.equal(left[0], 'backup-20200103T000000Z.db');
    assert.match(left[1]!, /^backup-2\d{7}T\d{6}Z\.db$/);
    assert.equal(left[2], 'pre-upgrade-v1-20200101T000000Z.db');
  });

  it('upgrades in place: stops the service first, keeps the agent, and drops the schedule when told to', async () => {
    writeFileSync(join(state, 'calls'), '');
    // A command of the same name that somebody else installed is not replaced.
    const foreign = join(temp.root, 'bin/llmwiki');
    writeFileSync(`${foreign}.mine`, '');
    renameSync(`${foreign}.mine`, foreign);

    const again = await run('--no-backup');
    assert.equal(again.code, 0, again.stderr + again.stdout);
    const made = calls();
    assert.ok(!made.some((call) => call.startsWith('useradd')));
    const order = ['systemctl stop llmwiki', 'systemctl restart llmwiki', 'systemctl disable --now llmwiki-backup.timer'].map((call) => made.indexOf(call));
    assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1]!)), made.join('\n'));
    assert.match(again.stdout, /The agent "my-agent" is there already; no new token was issued\./);
    assert.match(again.stdout, /bin\/llmwiki exists and is not from this script; left as it is/);
    assert.ok(lstatSync(foreign).isFile());
    assert.ok(!existsSync(join(temp.root, 'systemd/llmwiki-backup.timer')));
    assert.ok(!existsSync(join(temp.root, 'systemd/llmwiki-backup.service')));
    // Without --trust-proxy this time: the unit file says what was asked for now.
    assert.doesNotMatch(readFileSync(join(temp.root, 'systemd/llmwiki.service'), 'utf8'), /--trust-proxy/);
    assert.deepEqual(await spaces(port, token), [{ name: 'main', role: 'write' }]);
  });

  it('needs root, and paths a unit file can hold', async () => {
    // With the real "id": not to be tried where the tests themselves run as root.
    if (process.getuid?.() !== 0) {
      const notRoot = await exec('bash', [SCRIPT, ...args], baseEnv({ LLMWIKI_SYSTEMD_DIR: join(temp.root, 'systemd') }), temp.root);
      assert.equal(notRoot.code, 1);
      assert.match(notRoot.stderr, /--mode systemd needs root: run it with sudo/);
    }

    const spaced = await exec('bash', [SCRIPT, '--mode', 'systemd', '--prefix', join(temp.root, 'has space'), '--data', temp.dataDir], env, temp.root);
    assert.equal(spaced.code, 1);
    assert.match(spaced.stderr, /may contain only letters, digits/);
  });
});

/** A stand-in for "docker compose": the container is a server on a directory of this machine. */
function writeDockerShim(dir: string, containerBin: string): void {
  mkdirSync(containerBin, { recursive: true });
  // What the image has on its PATH.
  executable(join(containerBin, 'llmwiki-server'), `#!/bin/sh\nexec node ${JSON.stringify(join(REPO, 'packages/server/src/bin.ts'))} "$@"\n`);
  executable(
    join(dir, 'docker'),
    `#!/usr/bin/env node
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const state = process.env.SHIM_STATE;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(state, 'calls'), 'docker ' + args.join(' ') + (process.env.LLMWIKI_DOMAIN ? ' [LLMWIKI_DOMAIN=' + process.env.LLMWIKI_DOMAIN + ']' : '') + '\\n');
if (args.shift() !== 'compose') process.exit(64);
if (args[0] === 'version') process.exit(0);
while (args[0] === '-f' || args[0] === '--profile') args.splice(0, 2);

// The environment of the image: its data directory, and llmwiki-server on the PATH.
const inside = { ...process.env, LLMWIKI_DATA_DIR: path.join(state, 'volume'), PATH: ${JSON.stringify(containerBin)} + ':' + process.env.PATH };
const pidFile = path.join(state, 'container.pid');
const running = () => {
  try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0); return true; } catch { return false; }
};

const command = args.shift();
if (command === 'up') {
  if (running()) process.exit(0);
  // The entry point of the image: initialise or upgrade, then serve.
  const init = spawnSync('llmwiki-server', ['init'], { env: inside, stdio: 'ignore' });
  if (init.status !== 0) process.exit(1);
  const log = fs.openSync(path.join(state, 'container.log'), 'a');
  const proxy = process.env.LLMWIKI_DOMAIN ? ['--trust-proxy'] : [];
  const child = spawn('llmwiki-server', ['start', '--host', '127.0.0.1', '--port', process.env.SHIM_PORT, ...proxy], { env: inside, stdio: ['ignore', log, log], detached: true });
  fs.writeFileSync(pidFile, String(child.pid));
  child.unref();
  process.exit(0);
}
if (command === 'exec') {
  if (args[0] === '-T') args.shift();
  if (args.shift() !== 'llmwiki') process.exit(64);
  if (!running()) { console.error('service "llmwiki" is not running'); process.exit(1); }
  // Port 8787 inside the container is the port of the stand-in server here.
  const rest = args.map((arg) => arg.replace('127.0.0.1:8787', '127.0.0.1:' + process.env.SHIM_PORT));
  const done = spawnSync(rest[0], rest.slice(1), { env: inside, stdio: 'inherit' });
  process.exit(done.status === null ? 1 : done.status);
}
process.exit(64);
`,
  );
}

describe('setup script: Docker, with a stand-in for docker compose', { skip }, () => {
  let temp: TempDir;
  let port: number;
  let env: Record<string, string | undefined>;
  let state: string;
  let token: string;

  const calls = (): string[] => readFileSync(join(state, 'calls'), 'utf8').trim().split('\n');
  const compose = `docker compose -f ${join(REPO, 'docker-compose.yml')}`;

  before(async () => {
    temp = makeTempDir();
    port = await freePort();
    // Short, because the stand-in container keeps its admin socket here.
    state = join(temp.root, 's');
    for (const dir of ['shims', 's', 'systemd']) mkdirSync(join(temp.root, dir));
    writeDockerShim(join(temp.root, 'shims'), join(temp.root, 'image-bin'));
    // Whoever runs the tests, the script sees an ordinary account until a test says otherwise,
    // and nothing it writes can land outside the temporary directory.
    executable(join(temp.root, 'shims/id'), '#!/bin/sh\nif [ "$1" = "-u" ]; then echo 501; exit 0; fi\nexit 1\n');
    env = baseEnv({
      PATH: `${join(temp.root, 'shims')}:${basePath}`,
      SHIM_STATE: state,
      SHIM_PORT: String(port),
      LLMWIKI_SYSTEMD_DIR: join(temp.root, 'systemd'),
      LLMWIKI_HELPER_DIR: join(temp.root, 'sbin'),
    });
  });

  after(async () => {
    await stopPid(join(state, 'container.pid'));
    temp.remove();
  });

  it('builds, starts, and creates the space and the agent inside the container', async () => {
    const first = await exec('bash', [SCRIPT, '--mode', 'docker', '--space', 'manual', '--agent', 'codex-a', '--role', 'read', '--token-dir', 'tokens'], env, temp.root);
    assert.equal(first.code, 0, first.stderr + first.stdout);
    const made = calls();
    assert.equal(made[0], 'docker compose version');
    assert.equal(made[1], `${compose} up -d --build`);
    assert.ok(made.includes(`${compose} exec -T llmwiki llmwiki-server admin space create manual`));
    assert.ok(made.includes(`${compose} exec -T llmwiki llmwiki-server admin agent create codex-a --space manual --role read`));

    const tokenFile = join(temp.root, 'tokens/codex-a.token');
    assert.equal(modeOf(tokenFile), 0o600);
    token = readFileSync(tokenFile, 'utf8').trim();
    assert.ok(!first.stdout.includes(token) && !first.stderr.includes(token));
    assert.deepEqual(await spaces(port, token), [{ name: 'manual', role: 'read' }]);

    assert.match(first.stdout, /LLMWiki is running at http:\/\/127\.0\.0\.1:8787\n/);
    // Not root and no systemd: backups are named as left to do, not silently skipped.
    assert.match(first.stdout, /Backups: not scheduled: that needs systemd and root\./);
    assert.match(first.stdout, /run this again with --domain NAME/);
  });

  it('with a domain, starts the HTTPS profile; as root with systemd, schedules backups in the container', async () => {
    writeFileSync(join(state, 'calls'), '');
    writeRootShims(join(temp.root, 'shims'));
    const again = await exec('bash', [SCRIPT, '--mode', 'docker', '--space', 'manual', '--agent', 'codex-a', '--domain', 'kb.example.com', '--backup-keep', '1', '--token-dir', 'tokens'], env, temp.root);
    assert.equal(again.code, 0, again.stderr + again.stdout);
    const made = calls();
    assert.equal(made[1], `${compose} --profile https up -d --build [LLMWIKI_DOMAIN=kb.example.com]`);
    assert.match(again.stdout, /The space "manual" is there already\.\nThe agent "codex-a" is there already; no new token was issued\./);
    assert.match(again.stdout, /LLMWiki is running at https:\/\/kb\.example\.com\n/);
    // What to run on the machines of the agents carries the address they will reach.
    assert.match(again.stdout, /\.\/scripts\/setup-agent\.sh --url https:\/\/kb\.example\.com --token-file \.\/codex-a\.token/);
    assert.ok(made.includes('systemctl enable --now llmwiki-backup.timer'));

    const helper = join(temp.root, 'sbin/llmwiki-docker-backup');
    assert.match(readFileSync(join(temp.root, 'systemd/llmwiki-backup.service'), 'utf8'), new RegExp(`^ExecStart=${esc(helper)}$`, 'm'));
    // The backup command works as written: one new backup in the volume, the old one gone.
    const backups = join(state, 'volume/backups');
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, 'backup-20200101T000000Z.db'), '');
    utimesSync(join(backups, 'backup-20200101T000000Z.db'), new Date(2020, 0, 1), new Date(2020, 0, 1));
    // In the container the volume is /data.
    writeFileSync(helper, readFileSync(helper, 'utf8').replace('/data/backups', backups));
    const ran = await exec(helper, [], env);
    assert.equal(ran.code, 0, ran.stderr);
    const left = readdirSync(backups);
    assert.equal(left.length, 1, left.join(' '));
    assert.match(left[0]!, /^backup-2\d{7}T\d{6}Z\.db$/);
    assert.notEqual(left[0], 'backup-20200101T000000Z.db');
  });

  it('says so when there is no Docker', async () => {
    // Only where the system directories really have none: this must never start a container.
    if (['/usr/bin/docker', '/bin/docker'].some((path) => existsSync(path))) return;
    const none = await exec('bash', [SCRIPT, '--mode', 'docker'], baseEnv({ PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }), temp.root);
    assert.equal(none.code, 1);
    assert.match(none.stderr, /--mode docker needs Docker/);
  });
});
