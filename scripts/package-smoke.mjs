#!/usr/bin/env node
/**
 * Installs the built packages the way a user would, from their tarballs into an empty
 * prefix outside this repository, and walks through first use with the installed commands:
 * initialise, start, create a space and an agent, log in, install the skill, import, query,
 * fetch a compile context, back up, restore, reindex.
 *
 * It catches what the test suite cannot see, because the suite runs the sources in place:
 * a file missing from a package, a path that only resolves inside the repository, a
 * dependency that is not declared.
 *
 *   node scripts/build-packages.mjs && node scripts/package-smoke.mjs
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const build = join(root, 'build');
if (!existsSync(join(build, 'server', 'package.json'))) {
  console.error('error: build/ is missing. Run "node scripts/build-packages.mjs" first.');
  process.exit(2);
}

// Short on purpose: the admin socket lives in the data directory, and socket paths are limited to about 100 bytes.
const work = mkdtempSync('/tmp/lwp-');
const started = Date.now();
let server;
let commands = 0;

function fail(message) {
  console.error(`FAILED: ${message}`);
  server?.kill('SIGKILL');
  process.exit(1);
}

try {
  const tarballs = ['contracts', 'server', 'cli'].map((name) => {
    const out = execFileSync('npm', ['pack', '--silent', '--pack-destination', work], { cwd: join(build, name), encoding: 'utf8' });
    return join(work, out.trim().split('\n').at(-1));
  });
  const prefix = join(work, 'install');
  mkdirSync(prefix);
  execFileSync('npm', ['install', '--prefix', prefix, '--offline', '--no-audit', '--no-fund', '--silent', ...tarballs], { stdio: 'inherit' });

  const typescript = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.name.endsWith('.ts')) typescript.push(join(dir, entry.name));
    }
  };
  walk(join(prefix, 'node_modules'));
  if (typescript.length > 0) fail(`TypeScript files were installed: ${typescript.slice(0, 3).join(', ')}`);

  const bin = (name) => join(prefix, 'node_modules', '.bin', name);
  const data = join(work, 'd');
  const env = { ...process.env, HOME: join(work, 'home'), LLMWIKI_CONFIG: join(work, 'home', 'llmwiki.json'), LLMWIKI_DATA_DIR: data };
  delete env.LLMWIKI_TOKEN;
  delete env.LLMWIKI_URL;
  delete env.LLMWIKI_SPACE;
  mkdirSync(env.HOME);
  /** Runs an installed command as a user would type it; returns what it printed. */
  const run = (name, args, options = {}) => {
    commands += 1;
    const result = spawnSync(bin(name), args, { env, encoding: 'utf8', cwd: work });
    const line = `${name} ${args.join(' ')}`;
    if (result.status !== (options.status ?? 0)) fail(`"${line}" exited with ${result.status}\n${result.stdout}${result.stderr}`);
    console.log(`ok  ${line}`);
    return result.stdout;
  };

  const version = run('llmwiki-server', ['--version']).trim();
  const expected = JSON.parse(readFileSync(join(build, 'server', 'package.json'), 'utf8')).version;
  if (!version.includes(expected)) fail(`the installed server reports version "${version}", expected ${expected}`);
  run('llmwiki-server', ['init']);

  commands += 1;
  server = spawn(bin('llmwiki-server'), ['start', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => reject(new Error('the server did not report its port within 10 seconds')), 10_000);
    server.stdout.on('data', (chunk) => {
      buffered += chunk;
      const match = /"msg":"Server started"[^\n]*"port":(\d+)/.exec(buffered);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    server.once('exit', (code) => reject(new Error(`the server exited with ${code} before it was ready`)));
  });
  console.log(`ok  llmwiki-server start (port ${port})`);
  const url = `http://127.0.0.1:${port}`;
  if (!(await fetch(`${url}/readyz`)).ok) fail('the server is not ready');

  run('llmwiki-server', ['admin', 'space', 'create', 'manual']);
  const tokenFile = join(work, 'agent.token');
  run('llmwiki-server', ['admin', 'agent', 'create', 'codex-a', '--space', 'manual', '--role', 'write', '--token-file', tokenFile]);

  run('llmwiki', ['login', '--url', url, '--token-file', tokenFile]);
  const skills = join(work, 'skills');
  run('llmwiki', ['skill', 'install', '--agent', 'codex', '--dir', skills]);
  if (!existsSync(join(skills, 'llmwiki-skill', 'SKILL.md'))) fail('the skill was not installed from the package');

  const imported = JSON.parse(run('llmwiki', ['raw', 'import', join(root, 'eval', 'corpus', 'policies'), '--json']));
  const found = JSON.parse(run('llmwiki', ['query', '--json', '--', '出差住宿的费用上限是多少']));
  if (!Array.isArray(found.raws) || found.raws.length === 0) fail('a query found nothing in what was just imported');
  const context = join(work, 'ctx');
  run('llmwiki', ['compile', 'context', '--raw-path', found.raws[0].path, '--out', context, '--json']);
  if (!existsSync(join(context, 'rules.md'))) fail('the compile context has no rules.md: the built-in rules were not packaged');
  const exported = join(work, 'export');
  const help = spawnSync(bin('llmwiki'), ['--help'], { env, encoding: 'utf8' }).stdout;
  if (/^\s*export /m.test(help)) {
    run('llmwiki', ['export', '--out', exported]);
    if (!existsSync(join(exported, 'export.json'))) fail('the export has no manifest');
  }

  // Tags and the graph, through the installed commands.
  const tagged = JSON.parse(run('llmwiki', ['tag', 'add', 'smoke/test', '--path', found.raws[0].path, '--json']));
  if (!tagged.tags.includes('smoke/test')) fail('a tag that was just added is not on the source');
  const graph = JSON.parse(run('llmwiki', ['graph', '--json']));
  if (!Array.isArray(graph.nodes)) fail('the graph has no list of nodes');

  // The web interface is served from files that have to be in the package.
  const page = await fetch(`${url}/`);
  if (!page.ok || !(await page.text()).includes('/web/assets/app.js')) fail('the page of the web interface was not served: its files were not packaged');
  for (const asset of ['app.js', 'style.css']) {
    if (!(await fetch(`${url}/web/assets/${asset}`)).ok) fail(`the web interface is missing ${asset}`);
  }
  console.log('ok  GET / and its files');
  const web = JSON.parse(run('llmwiki-server', ['admin', 'web', 'status', '--json']));
  if (web.enabled !== true || web.adminPassword !== false) fail('the web interface should be served, with no administrator password until one is set');

  // The MCP server, as a client starts it: two requests on standard input, the answers on standard output.
  commands += 1;
  const asked = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'query', arguments: { query: '出差住宿的费用上限是多少' } } },
  ];
  const mcp = spawnSync(bin('llmwiki'), ['mcp'], { env, encoding: 'utf8', cwd: work, input: `${asked.map((message) => JSON.stringify(message)).join('\n')}\n` });
  const answers = mcp.stdout.trim().split('\n').map((line) => JSON.parse(line));
  const searched = answers.find((answer) => answer.id === 2)?.result;
  if (mcp.status !== 0 || answers.length !== 2 || searched?.isError === true || !(searched?.structuredContent?.raws?.length > 0)) {
    fail(`"llmwiki mcp" did not answer a search\n${mcp.stdout}${mcp.stderr}`);
  }
  console.log('ok  llmwiki mcp (initialize, tools/call query)');

  const backup = JSON.parse(run('llmwiki-server', ['backup', '--json'])).path;
  server.kill('SIGTERM');
  await new Promise((resolve) => server.once('exit', resolve));
  server = undefined;
  const restored = join(work, 'r');
  run('llmwiki-server', ['restore', '--from', backup, '--data', restored, '--previous', data]);
  run('llmwiki-server', ['reindex', '--data', restored]);
  run('llmwiki-server', ['systemd-unit', '--data', restored]);

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\nInstalled from tarballs and ran ${commands} commands in ${seconds} s; imported ${JSON.stringify(imported.summary)}.`);
} catch (error) {
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  server?.kill('SIGKILL');
  rmSync(work, { recursive: true, force: true });
}
