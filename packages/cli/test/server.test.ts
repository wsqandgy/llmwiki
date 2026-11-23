import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import { RAW_MAX_BYTES } from '@llmwiki/contracts';

import { startTestServer, type TestServer } from '../../server/test/support.ts';
import { makeSandbox, modeOf, run, type Sandbox } from './support.ts';

const TRAVEL = `# 差旅报销规定

员工出差需在返回后 30 天内提交报销申请，逾期不予受理。

## 住宿标准

| 城市级别 | 每晚上限 |
| --- | --- |
| 一线城市 | 600 元 |
| 其他城市 | 400 元 |
`;
const LEAVE = '# Leave policy\n\nAnnual leave is 15 working days and must be booked two weeks ahead.\n';
const ONBOARDING = '---\ntitle: New starter checklist\n---\n\nCollect a badge, a laptop and a locker key on the first day.\n';

/**
 * Forwards everything to the real server. After the first listing of sources it calls
 * `afterListing` before answering, which is exactly where a concurrent writer can slip in
 * between an import's listing and its uploads.
 */
async function startProxy(port: number, afterListing: () => Promise<void>): Promise<{ url: string; close(): Promise<void> }> {
  let pending: (() => Promise<void>) | undefined = afterListing;
  const proxy: Server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const upstream = httpRequest(
        { host: '127.0.0.1', port, method: incoming.method, path: incoming.url, agent: false, headers: { ...incoming.headers, connection: 'close' } },
        (response) => {
          const body: Buffer[] = [];
          response.on('data', (chunk: Buffer) => body.push(chunk));
          response.on('end', () => {
            const isListing = incoming.method === 'GET' && new URL(incoming.url ?? '/', 'http://localhost').pathname.endsWith('/raw');
            const hook = isListing ? pending : undefined;
            if (hook) pending = undefined;
            void (hook ? hook() : Promise.resolve()).then(() => {
              outgoing.writeHead(response.statusCode ?? 502, { 'content-type': response.headers['content-type'] ?? 'application/json' });
              outgoing.end(Buffer.concat(body));
            });
          });
        },
      );
      upstream.end(Buffer.concat(chunks));
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections();
        proxy.close(() => resolve());
      }),
  };
}

describe('against a real server', () => {
  let server: TestServer;
  let url: string;
  let manual: string;
  let writer: string;
  let reader: string;
  let colleague: string;
  let sandbox: Sandbox;

  const space = (id: string): string => `/api/v1/spaces/${id}`;
  const uploads = (): number => server.logs.filter((line) => line.includes('"method":"PUT"') && line.includes('/raw/by-path')).length;
  const stored = async (path: string): Promise<{ rev: number; stateSeq: number; body: string; rawId: string }> =>
    (await server.api('GET', `${space(manual)}/raw/by-path?path=${encodeURIComponent(path)}`, { token: reader })).body;
  const paths = async (): Promise<string[]> =>
    (await server.api('GET', `${space(manual)}/raw?limit=500`, { token: reader })).body.items.map((item: { path: string }) => item.path);
  /** Runs the CLI as the writing agent, logged in through the config file. */
  const cli = (argv: string[]) => run(sandbox, argv);

  before(async () => {
    server = await startTestServer();
    url = `http://127.0.0.1:${server.server.port}`;
    manual = await server.createSpace('manual');
    await server.createSpace('handbook');
    writer = (await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token;
    reader = (await server.createAgent('codex-b', { space: 'manual', role: 'read' })).token.token;
    colleague = (await server.createAgent('codex-c', { space: 'manual', role: 'write' })).token.token;
  });
  after(async () => {
    await server.stop();
  });
  beforeEach(() => {
    sandbox = makeSandbox();
    sandbox.saveLogin({ url, token: writer });
  });
  afterEach(() => sandbox.remove());

  describe('login', () => {
    beforeEach(() => {
      sandbox.remove();
      sandbox = makeSandbox();
    });

    it('checks the token from a file, saves the login privately and prints the granted spaces', async () => {
      const tokenFile = sandbox.write('codex-a.token', `${writer}\n`);
      const result = await cli(['login', '--url', `${url}/`, '--token-file', tokenFile, '--space', 'manual']);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, new RegExp(`^Logged in to ${url} \\(server \\d+\\.\\d+\\.\\d+\\)\nSaved to `));
      assert.match(result.stdout, /Spaces:\n {2}NAME\s+ROLE\s+ID\n {2}manual\s+write\s+s_[0-9a-z]{16}\nDefault space: manual\n$/);
      assert.ok(!result.stdout.includes(writer) && !result.stderr.includes(writer), 'the token is never printed');

      assert.deepEqual(JSON.parse(readFileSync(sandbox.configPath, 'utf8')), { url, token: writer, space: 'manual' });
      if (process.platform !== 'win32') {
        assert.equal(modeOf(sandbox.configPath), 0o600);
        assert.equal(modeOf(join(sandbox.configPath, '..')), 0o700);
      }
      // The saved login is all a later command needs.
      const spaces = await cli(['spaces', 'list', '--json']);
      assert.deepEqual(JSON.parse(spaces.stdout), { spaces: [{ id: manual, name: 'manual', role: 'write' }] });

      // Logging in again with another token keeps the server and the default space.
      const rotated = await run(sandbox, ['login', '--token-stdin'], { stdin: { text: colleague } });
      assert.equal(rotated.code, 0, rotated.stderr);
      assert.deepEqual(JSON.parse(readFileSync(sandbox.configPath, 'utf8')), { url, token: colleague, space: 'manual' });
    });

    it('reads the token from standard input when it is piped, or when asked to', async () => {
      const piped = await run(sandbox, ['login', '--url', url, '--json'], { stdin: { text: `${reader}\n` } });
      assert.equal(piped.code, 0, piped.stderr);
      const printed = JSON.parse(piped.stdout);
      assert.deepEqual(printed.spaces, [{ id: manual, name: 'manual', role: 'read' }]);
      assert.equal(printed.url, url);
      assert.equal(printed.space, null);
      assert.equal(printed.configPath, sandbox.configPath);
      assert.ok(!piped.stdout.includes(reader));
      assert.deepEqual(JSON.parse(readFileSync(sandbox.configPath, 'utf8')), { url, token: reader });

      // A second login replaces the first; the URL may come from the one already saved.
      const again = await run(sandbox, ['login', '--token-stdin'], { stdin: { text: `${writer}\r\n` } });
      assert.equal(again.code, 0, again.stderr);
      assert.equal(JSON.parse(readFileSync(sandbox.configPath, 'utf8')).token, writer);
    });

    it('does not wait for a token at a terminal, and never saves one the server rejects', async () => {
      const terminal = await run(sandbox, ['login', '--url', url], { stdin: 'tty' });
      assert.equal(terminal.code, 2);
      assert.match(terminal.stderr, /no token given: use --token-file FILE, or pipe the token on standard input/);

      const nothing = await run(sandbox, ['login', '--url', url]);
      assert.equal(nothing.code, 2);

      const empty = await run(sandbox, ['login', '--url', url], { stdin: { text: '\n' } });
      assert.equal(empty.code, 1);
      assert.match(empty.stderr, /no token arrived on standard input \(token_missing\)/);

      const wrong = await run(sandbox, ['login', '--url', url], { stdin: { text: 'lwk_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n' } });
      assert.equal(wrong.code, 1);
      assert.match(wrong.stderr, /rejected this token; nothing was saved.*\(unauthenticated\)/);

      const missingFile = await cli(['login', '--url', url, '--token-file', sandbox.path('no-such.token')]);
      assert.equal(missingFile.code, 1);
      assert.match(missingFile.stderr, /cannot read the token file .* \(file_error\)/);

      const both = await run(sandbox, ['login', '--url', url, '--token-file', 'x', '--token-stdin'], { stdin: { text: writer } });
      assert.equal(both.code, 2);

      const noSuchSpace = await run(sandbox, ['login', '--url', url, '--space', 'handbook'], { stdin: { text: writer } });
      assert.equal(noSuchSpace.code, 1);
      assert.match(noSuchSpace.stderr, /no space named "handbook"; nothing was saved\. Granted spaces: manual \(write\) \(space_not_found\)/);

      assert.ok(!existsSync(sandbox.configPath), 'none of these attempts saved anything');
    });

    it('refuses plain HTTP to another host before reading or sending the token, unless told otherwise', async () => {
      const refused = await run(sandbox, ['login', '--url', 'http://kb.example.com'], { stdin: { text: writer } });
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /refusing to send the access token to http:\/\/kb\.example\.com over plain http:\/\/.*\(insecure_http\)/);
      assert.deepEqual(refused.sleeps, []);
      assert.ok(!existsSync(sandbox.configPath));

      // Loopback needs no flag; giving it anyway is remembered for that server.
      const accepted = await run(sandbox, ['login', '--url', url, '--insecure-http'], { stdin: { text: writer } });
      assert.equal(accepted.code, 0, accepted.stderr);
      assert.deepEqual(JSON.parse(readFileSync(sandbox.configPath, 'utf8')), { url, token: writer, insecureHttp: true });
    });
  });

  describe('raw import', () => {
    let docs: string;

    beforeEach(() => {
      docs = sandbox.path('docs');
      sandbox.write('docs/policy/travel.md', TRAVEL);
      sandbox.write('docs/policy/leave.markdown', LEAVE);
      sandbox.write('docs/onboarding.MD', ONBOARDING);
    });

    it('creates sources, then finds them unchanged without uploading, then updates what changed', async () => {
      const first = await cli(['raw', 'import', docs]);
      assert.equal(first.code, 0, first.stderr);
      assert.match(first.stdout, /^created {4}onboarding\.MD \(rev 1, r_[0-9a-z]{16}\)\ncreated {4}policy\/leave\.markdown \(rev 1, r_[0-9a-z]{16}\)\ncreated {4}policy\/travel\.md \(rev 1, r_[0-9a-z]{16}\)\n/);
      assert.match(first.stdout, /\n3 files: 3 created, 0 updated, 0 unchanged, 0 skipped, 0 failed\n$/);
      assert.deepEqual(await paths(), ['onboarding.MD', 'policy/leave.markdown', 'policy/travel.md']);
      assert.equal((await stored('policy/travel.md')).body, TRAVEL);

      const before = uploads();
      // Line endings and a byte-order mark are not a change.
      writeFileSync(join(docs, 'policy', 'travel.md'), `﻿${TRAVEL.replace(/\n/g, '\r\n')}`);
      const second = await cli(['raw', 'import', docs, '--json']);
      assert.equal(second.code, 0, second.stderr);
      const report = JSON.parse(second.stdout);
      assert.deepEqual(report.summary, { total: 3, created: 0, updated: 0, skipped: 0, unchanged: 3, failed: 0 });
      assert.equal(report.spaceId, manual);
      assert.deepEqual(report.files.map((file: { path: string; outcome: string; rev: number }) => [file.path, file.outcome, file.rev]), [
        ['onboarding.MD', 'unchanged', 1],
        ['policy/leave.markdown', 'unchanged', 1],
        ['policy/travel.md', 'unchanged', 1],
      ]);
      assert.match(report.files[0].rawId, /^r_[0-9a-z]{16}$/);
      assert.equal(uploads(), before, 'nothing was uploaded for unchanged files');

      writeFileSync(join(docs, 'policy', 'leave.markdown'), `${LEAVE}\nCarry-over is capped at 5 days.\n`);
      const third = await cli(['raw', 'import', docs]);
      assert.equal(third.code, 0, third.stderr);
      assert.match(third.stdout, /unchanged {2}onboarding\.MD \(rev 1\)\nupdated {4}policy\/leave\.markdown \(rev 2, r_[0-9a-z]{16}\)\nunchanged {2}policy\/travel\.md \(rev 1\)\n3 files: 0 created, 1 updated, 2 unchanged, 0 skipped, 0 failed\n$/);
      assert.equal(uploads(), before + 1);
      assert.match((await stored('policy/leave.markdown')).body, /Carry-over is capped/);
    });

    it('imports a single file under its base name, whatever its extension', async () => {
      const file = sandbox.write('elsewhere/deep/Release notes.txt', '# Release notes\n\nNothing yet.\n');
      const result = await cli(['raw', 'import', file, '--space', 'manual']);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /^created {4}Release notes\.txt \(rev 1, /);
      assert.equal((await stored('Release notes.txt')).body, '# Release notes\n\nNothing yet.\n');
    });

    it('walks only regular Markdown files, skipping links, hidden directories and node_modules', { skip: process.platform === 'win32' }, async () => {
      const tree = sandbox.path('tree');
      sandbox.write('tree/guide/setup.md', '# Setup guide\n\nInstall, then log in.\n');
      sandbox.write('tree/guide/notes.txt', 'not Markdown\n');
      sandbox.write('tree/guide/diagram.md.png', 'not Markdown either\n');
      sandbox.write('tree/.obsidian/workspace.md', '# Editor state\n');
      sandbox.write('tree/node_modules/pkg/README.md', '# A dependency\n');
      sandbox.write('tree/guide/.draft.md', '# A hidden file is still a file\n\nOnly hidden directories are skipped.\n');
      // Decomposed "é": the path stored in the space is the composed form.
      sandbox.write('tree/café/menu.md', '# Menu\n\nCoffee and cake.\n');
      const outside = sandbox.write('outside/secret.md', '# Outside the root\n\nThe xylophonist rehearsal schedule must never be imported.\n');
      symlinkSync(outside, join(tree, 'guide', 'linked.md'));
      symlinkSync(sandbox.path('outside'), join(tree, 'linked-dir'));
      mkdirSync(join(tree, 'empty'));

      const result = await cli(['raw', 'import', tree, '--json']);
      assert.equal(result.code, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.deepEqual(report.files.map((file: { path: string }) => file.path), ['café/menu.md', 'guide/.draft.md', 'guide/setup.md']);
      assert.equal(report.ignoredSymlinks, 2);
      const all = await paths();
      assert.ok(all.includes('café/menu.md'));
      for (const absent of ['guide/linked.md', 'linked-dir/secret.md', '.obsidian/workspace.md', 'node_modules/pkg/README.md', 'guide/notes.txt']) {
        assert.ok(!all.includes(absent), absent);
      }
      const search = await server.api('POST', `${space(manual)}/query`, { token: reader, body: { query: 'xylophonist rehearsal' } });
      assert.deepEqual(search.body.raws, []);

      const text = await cli(['raw', 'import', tree]);
      assert.match(text.stdout, /3 files: 0 created, 0 updated, 3 unchanged, 0 skipped, 0 failed\nIgnored 2 symbolic links\.\n$/);
    });

    it('reports a file that is not UTF-8 and one that is too large, and still imports the rest', async () => {
      const mixed = sandbox.path('mixed');
      sandbox.write('mixed/a-good.md', '# Stocktake procedure\n\nCount every shelf twice.\n');
      sandbox.write('mixed/b-latin1.md', Buffer.from([0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a]));
      sandbox.write('mixed/c-huge.md', Buffer.alloc(RAW_MAX_BYTES + 1, 0x61));
      sandbox.write('mixed/d-good.md', '# Damaged book write-off\n\nRecord the title and the reason.\n');

      const before = uploads();
      const result = await cli(['raw', 'import', mixed]);
      assert.equal(result.code, 1);
      assert.match(result.stdout, /^created {4}a-good\.md \(rev 1, /);
      assert.match(result.stdout, /\nfailed {5}b-latin1\.md: "b-latin1\.md" is not valid UTF-8; convert it to UTF-8 and import it again \(invalid_utf8\)\n/);
      assert.match(result.stdout, new RegExp(`\nfailed {5}c-huge\\.md: "c-huge\\.md" is ${RAW_MAX_BYTES + 1} bytes; one source may be at most ${RAW_MAX_BYTES} bytes.* \\(payload_too_large\\)\n`));
      assert.match(result.stdout, /\ncreated {4}d-good\.md \(rev 1, /);
      assert.match(result.stdout, /\n4 files: 2 created, 0 updated, 0 unchanged, 0 skipped, 2 failed\n$/);
      assert.equal(result.stderr, 'error: 2 of 4 files could not be imported (import_failed)\n');
      assert.equal(uploads(), before + 2, 'the two bad files never left this machine');
      const all = await paths();
      assert.ok(all.includes('a-good.md') && all.includes('d-good.md'));
      assert.ok(!all.includes('b-latin1.md') && !all.includes('c-huge.md'));

      const asJson = await cli(['raw', 'import', mixed, '--json']);
      assert.equal(asJson.code, 1);
      const report = JSON.parse(asJson.stdout);
      assert.deepEqual(report.summary, { total: 4, created: 0, updated: 0, skipped: 0, unchanged: 2, failed: 2 });
      assert.deepEqual(report.files[1].error, {
        code: 'invalid_utf8',
        message: '"b-latin1.md" is not valid UTF-8; convert it to UTF-8 and import it again',
        retryable: false,
      });
      assert.equal(report.files[2].error.code, 'payload_too_large');
      assert.deepEqual(report.files[2].error.details, { path: 'c-huge.md', bytes: RAW_MAX_BYTES + 1, limitBytes: RAW_MAX_BYTES });
      assert.deepEqual(JSON.parse(asJson.stderr), { code: 'import_failed', message: '2 of 4 files could not be imported', retryable: false });
    });

    it('never overwrites what someone else wrote after the import started', async () => {
      const shared = sandbox.path('shared');
      sandbox.write('shared/pricing.md', '# Pricing\n\nThe series is priced at 45 per volume.\n');
      sandbox.write('shared/returns.md', '# Returns\n\nReturns are accepted within 7 days.\n');
      assert.equal((await cli(['raw', 'import', shared])).code, 0);

      // Both files change locally; a colleague changes one of them on the server in between.
      sandbox.write('shared/pricing.md', '# Pricing\n\nThe series is priced at 48 per volume.\n');
      sandbox.write('shared/returns.md', '# Returns\n\nReturns are accepted within 14 days.\n');
      const theirs = '# Pricing\n\nThe series is priced at 52 per volume, as agreed on Monday.\n';
      const proxy = await startProxy(server.server.port, async () => {
        const current = await stored('pricing.md');
        const reply = await server.api('PUT', `${space(manual)}/raw/by-path`, {
          token: colleague,
          body: { path: 'pricing.md', body: theirs, expectedRev: current.rev, expectedStateSeq: current.stateSeq },
        });
        assert.equal(reply.body.outcome, 'updated');
      });
      try {
        // The saved token belongs to the server's own address, so the proxy needs the token given explicitly.
        const result = await run(sandbox, ['raw', 'import', shared, '--url', proxy.url], { env: { LLMWIKI_TOKEN: writer } });
        assert.equal(result.code, 1);
        assert.match(result.stdout, /^failed {5}pricing\.md: "pricing\.md" changed since this import started; .* \(version_conflict\)\n/);
        assert.match(result.stdout, /\n {11}Someone else changed this source after the import started\. Run the import again: /);
        assert.match(result.stdout, /To see what they wrote first: llmwiki raw get --path "pricing\.md"\n/);
        assert.match(result.stdout, /\nupdated {4}returns\.md \(rev 2, /);
        assert.match(result.stdout, /\n2 files: 0 created, 1 updated, 0 unchanged, 0 skipped, 1 failed\n$/);
        assert.deepEqual(result.sleeps, [], 'a conflict is not retried');
      } finally {
        await proxy.close();
      }
      const afterConflict = await stored('pricing.md');
      assert.equal(afterConflict.body, theirs, "the colleague's version is still the current one");
      assert.equal(afterConflict.rev, 2);

      // Running the import again starts from the current state: the local file becomes revision 3.
      const again = await cli(['raw', 'import', shared]);
      assert.equal(again.code, 0, again.stderr);
      assert.match(again.stdout, /^updated {4}pricing\.md \(rev 3, .*\nunchanged {2}returns\.md \(rev 2\)\n/);
      assert.match((await stored('pricing.md')).body, /48 per volume/);
    });

    it('stops uploading once the server says the agent may not write, instead of failing every file the same way', async () => {
      sandbox.saveLogin({ url, token: reader });
      for (const name of ['one', 'two', 'three']) sandbox.write(`denied/${name}.md`, `# Denied ${name}\n\nA reader cannot import this.\n`);
      const before = uploads();
      const result = await cli(['raw', 'import', sandbox.path('denied'), '--json']);
      assert.equal(result.code, 1);
      const report = JSON.parse(result.stdout);
      assert.deepEqual(report.files.map((file: { path: string; error: { code: string } }) => [file.path, file.error.code]), [
        ['one.md', 'forbidden'],
        ['three.md', 'forbidden'],
        ['two.md', 'forbidden'],
      ]);
      assert.doesNotMatch(report.files[0].error.message, /^not attempted/);
      assert.equal(report.files[1].error.message, `not attempted: ${report.files[0].error.message}`);
      assert.equal(report.files[2].error.message, report.files[1].error.message);
      assert.equal(uploads(), before + 1);
    });

    it('fails clearly for a path that does not exist, and says so when a directory holds no Markdown', async () => {
      const missing = await cli(['raw', 'import', sandbox.path('no-such-dir')]);
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /^error: cannot read .*no-such-dir: .* \(file_error\)\n$/);

      mkdirSync(sandbox.path('bare'));
      sandbox.write('bare/readme.txt', 'plain text\n');
      const bare = await cli(['raw', 'import', sandbox.path('bare')]);
      assert.equal(bare.code, 0);
      assert.match(bare.stdout, /^No Markdown files \(\.md, \.markdown\) found in /);
    });
  });

  describe('reading', () => {
    let travelId: string;

    before(async () => {
      const seeded = makeSandbox();
      try {
        seeded.saveLogin({ url, token: writer });
        seeded.write('docs/policy/travel.md', TRAVEL);
        seeded.write('docs/policy/leave.markdown', LEAVE);
        const result = await run(seeded, ['raw', 'import', seeded.path('docs')]);
        assert.ok(result.code === 0, result.stderr);
      } finally {
        seeded.remove();
      }
      travelId = (await stored('policy/travel.md')).rawId;
    });

    it('prints a source exactly as stored, by path or by id, or writes it to a file', async () => {
      const byPath = await cli(['raw', 'get', '--path', 'policy/travel.md']);
      assert.equal(byPath.code, 0, byPath.stderr);
      assert.equal(byPath.stdout, TRAVEL);

      const byId = await cli(['raw', 'get', '--id', travelId]);
      assert.equal(byId.stdout, TRAVEL);

      const target = sandbox.path('travel-copy.md');
      const toFile = await cli(['raw', 'get', '--path', 'policy/travel.md', '--out', target]);
      assert.equal(toFile.code, 0, toFile.stderr);
      assert.equal(readFileSync(target, 'utf8'), TRAVEL);
      assert.match(toFile.stdout, /^Wrote policy\/travel\.md \(rev \d+, r_[0-9a-z]{16}\) to .*travel-copy\.md\n$/);

      const asJson = await cli(['raw', 'get', '--id', travelId, '--json']);
      const detail = JSON.parse(asJson.stdout);
      assert.equal(detail.body, TRAVEL);
      assert.equal(detail.path, 'policy/travel.md');
      assert.equal(detail.rawId, travelId);
      assert.equal(detail.compiled, false);

      const current = await cli(['raw', 'get', '--path', 'policy/travel.md', '--rev', String(detail.rev)]);
      assert.equal(current.stdout, TRAVEL);

      const missing = await cli(['raw', 'get', '--path', 'policy/nonesuch.md']);
      assert.equal(missing.code, 1);
      assert.equal(missing.stdout, '');
      assert.equal(missing.stderr, 'error: No such source in this space (not_found)\n');
      // A revision that no entry cites is history, which is not served.
      const history = await cli(['raw', 'get', '--id', travelId, '--rev', '99']);
      assert.equal(history.code, 1);
      assert.match(history.stderr, /\(not_found\)/);
    });

    it('lists the sources of a space', async () => {
      const result = await cli(['raw', 'list']);
      assert.equal(result.code, 0, result.stderr);
      const [header, ...rows] = result.stdout.trimEnd().split('\n');
      assert.match(header!, /^PATH\s+REV\s+BYTES\s+COMPILED\s+TAGS\s+UPDATED\s+ID$/);
      const travel = rows.find((row) => row.startsWith('policy/travel.md'));
      assert.match(travel!, new RegExp(`^policy/travel\\.md\\s+\\d+\\s+${Buffer.byteLength(TRAVEL)}\\s+no\\s+\\S+\\s+${travelId}$`));

      const asJson = JSON.parse((await cli(['raw', 'list', '--json'])).stdout);
      assert.equal(asJson.nextCursor, null);
      assert.ok(asJson.items.some((item: { path: string }) => item.path === 'policy/leave.markdown'));
    });

    it('queries one space or all of them, and says when nothing matches', async () => {
      const found = await cli(['query', '帮我查一下住宿标准']);
      assert.equal(found.code, 0, found.stderr);
      assert.match(found.stdout, /^Results for "帮我查一下住宿标准", searched as "住宿标准" in space manual\n/);
      assert.match(found.stdout, /Wiki entries: none\. No compiled entry matches; only the sources below do\./);
      assert.match(found.stdout, /Source evidence \(\d\)\n\n1\. policy\/travel\.md@\d+ {2}差旅报销规定\n {3}Id: r_[0-9a-z]{16}\n {3}Excerpt \(差旅报销规定 > 住宿标准\):\n/);
      assert.match(found.stdout, /城市级别/);

      const everywhere = await cli(['query', '--space', 'all', '--limit', '3', 'annual', 'leave', '--json']);
      assert.equal(everywhere.code, 0, everywhere.stderr);
      const response = JSON.parse(everywhere.stdout);
      assert.equal(response.query, 'annual leave');
      assert.equal(response.raws[0].path, 'policy/leave.markdown');
      assert.equal(response.raws[0].spaceId, manual);

      const nothing = await cli(['query', 'zeppelin', 'maintenance']);
      assert.equal(nothing.code, 0);
      assert.match(nothing.stdout, /^Nothing found for "zeppelin maintenance" in space manual\.\n/);

      const asReader = await run(sandbox, ['query', '住宿标准'], { env: { LLMWIKI_TOKEN: reader } });
      assert.equal(asReader.code, 0, asReader.stderr);
      assert.match(asReader.stdout, /policy\/travel\.md@/);
    });

    it('shows what waits to be compiled, to writers only', async () => {
      const result = await cli(['status']);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, new RegExp(`^Space manual \\(${manual}\\): \\d+ to compile, 0 with updated sources, 0 hidden\n`));
      assert.match(result.stdout, new RegExp(`\n {2}policy/travel\\.md@\\d+ {2}${travelId} {2}never compiled {2}差旅报销规定\n`));
      assert.match(result.stdout, /\nEntries whose sources changed \(0\)\n {2}\(none\)\n/);

      const pending = JSON.parse((await cli(['status', '--kind', 'pending_raws', '--json'])).stdout);
      assert.equal(pending.pendingRaws.nextCursor, null);
      assert.equal(pending.pendingRaws.items.length, pending.counts.pendingRaws);
      assert.equal(pending.staleWikis, undefined);
      assert.ok(pending.pendingRaws.items.some((item: { rawId: string }) => item.rawId === travelId));

      const asReader = await run(sandbox, ['status'], { env: { LLMWIKI_TOKEN: reader } });
      assert.equal(asReader.code, 1);
      assert.match(asReader.stderr, /^error: .+ \(forbidden\)\n {2}Check the space and your role/);
    });
  });
});
