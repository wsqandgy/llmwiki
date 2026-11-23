#!/usr/bin/env node
/**
 * A throw-away server with this corpus imported, for running an agent against.
 *
 *   node eval/instance.mjs start --dir DIR [--port N]
 *   node eval/instance.mjs stop --dir DIR
 *
 * `start` creates DIR, initialises a data directory in it, starts a server in the
 * background, creates the space `eval` and an agent with write access, logs the CLI in
 * with a config file of its own, and imports every document under eval/corpus. It prints
 * the environment the agent under test needs. Nothing outside DIR is touched: the login
 * goes into DIR/cli.json, not into your own configuration.
 *
 * DIR has to be short. The admin socket lives in the data directory, and a socket path is
 * limited to about a hundred bytes; something like /tmp/lwe-a works everywhere.
 *
 * Then, for the compile-quality run: give the agent the printed environment and the skill,
 * ask it to compile everything that is pending, and score the result with
 *
 *   LLMWIKI_CONFIG=DIR/cli.json node eval/score-compile.mjs --details
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const bin = (name) => join(here, '..', 'node_modules', '.bin', name);
const { values, positionals } = parseArgs({
  options: { dir: { type: 'string' }, port: { type: 'string', default: '0' } },
  allowPositionals: true,
});
const command = positionals[0];
if ((command !== 'start' && command !== 'stop') || values.dir === undefined) {
  console.error('usage: node eval/instance.mjs start|stop --dir DIR [--port N]');
  process.exit(2);
}
const dir = resolve(values.dir);
const data = join(dir, 'data');
const pidFile = join(dir, 'server.pid');
const config = join(dir, 'cli.json');

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}
function run(name, args, env = {}) {
  const result = spawnSync(bin(name), args, { encoding: 'utf8', env: { ...process.env, LLMWIKI_DATA_DIR: data, LLMWIKI_CONFIG: config, ...env } });
  if (result.status !== 0) fail(`${name} ${args.join(' ')} failed:\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

if (command === 'stop') {
  if (!existsSync(pidFile)) fail(`no server was started in ${dir}`);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  try {
    process.kill(pid, 'SIGTERM');
    console.log(`Stopped the server (pid ${pid}). The data is still in ${data}; delete ${dir} when you are done with it.`);
  } catch {
    console.log(`The server (pid ${pid}) was not running.`);
  }
  rmSync(pidFile, { force: true });
  process.exit(0);
}

if (existsSync(data)) fail(`${data} exists already. Use a new directory, or delete this one.`);
if (Buffer.byteLength(join(data, 'admin.sock')) > 100) fail(`${dir} is too long a path for the admin socket. Use something like /tmp/lwe-a.`);
mkdirSync(dir, { recursive: true });
run('llmwiki-server', ['init']);

const log = openSync(join(dir, 'server.log'), 'a');
const server = spawn(bin('llmwiki-server'), ['start', '--port', values.port, '--rate-limit', '0'], {
  env: { ...process.env, LLMWIKI_DATA_DIR: data },
  detached: true,
  stdio: ['ignore', log, log],
});
server.unref();
writeFileSync(pidFile, `${server.pid}\n`);

let port;
for (let attempt = 0; attempt < 100 && port === undefined; attempt += 1) {
  await new Promise((done) => setTimeout(done, 100));
  port = /"msg":"Server started"[^\n]*"port":(\d+)/.exec(readFileSync(join(dir, 'server.log'), 'utf8'))?.[1];
}
if (port === undefined) fail(`the server did not start; see ${join(dir, 'server.log')}`);
const url = `http://127.0.0.1:${port}`;

run('llmwiki-server', ['admin', 'space', 'create', 'eval']);
const tokenFile = join(dir, 'agent.token');
run('llmwiki-server', ['admin', 'agent', 'create', 'compiler', '--space', 'eval', '--role', 'write', '--token-file', tokenFile]);
run('llmwiki', ['login', '--url', url, '--token-file', tokenFile, '--space', 'eval']);
const imported = JSON.parse(run('llmwiki', ['raw', 'import', join(here, 'corpus'), '--json']));

console.log(`Server: ${url} (pid ${server.pid}, log ${join(dir, 'server.log')})`);
console.log(`Imported: ${JSON.stringify(imported.summary)}`);
console.log('\nFor the agent under test:');
console.log(`  export LLMWIKI_CONFIG=${config}`);
console.log(`  export PATH=${join(here, '..', 'node_modules', '.bin')}:$PATH`);
console.log(`  skill: ${join(here, '..', 'skills', 'llmwiki-skill', 'SKILL.md')}`);
console.log(`\nWhen it is done:\n  LLMWIKI_CONFIG=${config} node eval/score-compile.mjs --details\n  node eval/instance.mjs stop --dir ${dir}`);
