import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';

import type { CompileOperation, RawDetail, WikiDetail } from '@llmwiki/contracts';

import { startTestServer, type TestServer } from '../../server/test/support.ts';
import { readFrontMatter } from './front-matter.ts';
import { SPACE_ID, TOKEN, failure, makeSandbox, modeOf, run, startFakeServer, type FakeHandler, type FakeReply, type FakeServer, type Sandbox } from './support.ts';

const WINDOWS = process.platform === 'win32';

const TRAVEL = '# 差旅报销规定\n\n出差返回后三十天内提交报销申请，逾期不予受理。\n';
const TRAVEL_UPDATED = `${TRAVEL}\n## 餐补\n\n餐补每人每天一百元。\n`;
const EXTRA = '# 差旅补充规定\n\n海外出差须提前十个工作日报总经理审批。\n';
// No line break at the end: an export must not add one.
const ONBOARDING = '# 新员工入职\n\n第一天领取工牌、电脑和储物柜钥匙。';
const UNCOMPILED = '---\ntitle: Never compiled\n---\n\nNobody has turned this into an entry yet. 😀\n';

const sha256 = (content: string | Uint8Array): string => createHash('sha256').update(content).digest('hex');

/** Every file below `dir`, and every directory that holds nothing, with forward slashes. */
function tree(dir: string): string[] {
  const walk = (at: string, prefix: string): string[] =>
    readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
      const name = `${prefix}${entry.name}`;
      if (!entry.isDirectory()) return [name];
      const below = walk(join(at, entry.name), `${name}/`);
      return below.length > 0 ? below : [`${name}/`];
    });
  return walk(dir, '').sort();
}

function manifestOf(dir: string): any {
  return JSON.parse(readFileSync(join(dir, 'export.json'), 'utf8'));
}

/**
 * Forwards everything to the real server. Before the first listing of wiki entries is
 * answered it calls `afterListing`: the export has listed everything by then and fetched
 * nothing, which is where a change made by somebody else slips in.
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
            const isListing = incoming.method === 'GET' && new URL(incoming.url ?? '/', 'http://localhost').pathname.endsWith('/wiki');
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

/** What a test needs to fill a space on a real server: sources, entries, and what an administrator does to them. */
function seeding(server: TestServer, spaceId: string, spaceName: string, token: string) {
  const base = `/api/v1/spaces/${spaceId}`;
  return {
    /** Imports a source, or its next revision, and returns its id. */
    async source(path: string, body: string): Promise<string> {
      const current = await server.api('GET', `${base}/raw/by-path?path=${encodeURIComponent(path)}`, { token });
      const expected = current.status === 200 ? { expectedRev: current.body.rev, expectedStateSeq: current.body.stateSeq } : { expectedRev: 0, expectedStateSeq: 0 };
      const stored = await server.api('PUT', `${base}/raw/by-path`, { token, body: { path, body, ...expected } });
      assert.equal(stored.status, 200, stored.text);
      return stored.body.rawId;
    },
    /** Compiles the sources into one new entry and returns it as the server stores it. */
    async entry(rawIds: string[], operation: Omit<CompileOperation, 'addSources'>): Promise<WikiDetail> {
      const context = await server.api('POST', `${base}/compile/context`, { token, body: { rawIds } });
      assert.equal(context.status, 200, context.text);
      const applied = await server.api('POST', `${base}/compile/apply`, {
        token,
        body: {
          requestId: randomBytes(32).toString('hex'),
          manifest: context.body.manifest,
          inputs: context.body.manifest.raws.map((raw: { rawId: string }) => ({ rawId: raw.rawId, status: 'done' })),
          operations: [{ ...operation, addSources: rawIds }],
        },
      });
      assert.equal(applied.status, 200, applied.text);
      const stored = await server.api('GET', `${base}/wiki/${applied.body.objects[0].wikiId}`, { token });
      assert.equal(stored.status, 200, stored.text);
      return stored.body;
    },
    /** Withdraws a source; the entries that cite it are hidden with it. */
    async archive(path: string): Promise<void> {
      const archived = await server.admin('POST', `/admin/spaces/${spaceName}/raw/archive`, { path });
      assert.equal(archived.status, 200, archived.text);
    },
  };
}

describe('export against a real server', () => {
  let server: TestServer;
  let url: string;
  let manual: string;
  let handbook: string;
  let reader: string;
  let outsider: string;
  let sandbox: Sandbox;
  const rawIds: Record<string, string> = {};
  let travel: WikiDetail;
  let onboarding: WikiDetail;
  let ledger: WikiDetail;

  const requests = (): number => server.logs.filter((line) => line.includes('"via":"api"')).length;
  /** Runs the CLI as the read-only agent, logged in through the config file. */
  const cli = (argv: string[]) => run(sandbox, argv, { now: () => new Date('2026-11-22T08:00:00.000Z') });

  before(async () => {
    server = await startTestServer();
    url = `http://127.0.0.1:${server.server.port}`;
    manual = await server.createSpace('manual');
    handbook = await server.createSpace('handbook');
    const writer = (await server.createAgent('codex-a', { space: 'manual', role: 'write' })).token.token;
    reader = (await server.createAgent('claude-b', { space: 'manual', role: 'read' })).token.token;
    outsider = (await server.createAgent('codex-c', { space: 'handbook', role: 'write' })).token.token;

    const seed = seeding(server, manual, 'manual', writer);
    for (const [path, body] of [
      ['policy/travel.md', TRAVEL],
      ['policy/travel-extra.md', EXTRA],
      ['指南/新员工 入职.md', ONBOARDING],
      ['notes/deep/inside/uncompiled.md', UNCOMPILED],
      // Characters a Windows file name cannot have.
      ['Q&A: what? "why".md', '# Questions\n\nWhy is the sky blue?\n'],
      // Two directories and two files that a case-insensitive file system takes for one.
      ['Docs/README.md', '# Ledger\n\nThe ledger system records every sale of the shop.\n'],
      ['docs/readme.md', '# Lower case\n\nA different file in a different directory.\n'],
      // A file named like a directory.
      ['policy', '# Policy index\n\nSee the files under policy/.\n'],
      ['withdrawn/old.md', '# Old price list\n\nThe 2019 prices no longer apply.\n'],
      ['withdrawn/cited.md', '# Loyalty scheme\n\nThe loyalty scheme gives one point per yuan spent.\n'],
    ] as const) {
      rawIds[path] = await seed.source(path, body);
    }

    travel = await seed.entry([rawIds['policy/travel.md']!, rawIds['policy/travel-extra.md']!], {
      type: 'manual',
      title: '差旅报销：时限与标准？',
      summary: '出差报销的时限和海外审批',
      aliases: ['出差报销', '报销: "差旅"'],
      body: '## 步骤\n\n出差返回后三十天内提交报销申请，逾期不予受理。海外出差须提前十个工作日报总经理审批。\n\n---\n\n报销时须附行程单与票据原件。',
    });
    onboarding = await seed.entry([rawIds['指南/新员工 入职.md']!], {
      type: 'strategy',
      title: '入职第一周 checklist',
      summary: '新员工第一天要领的东西',
      evidence: 'verified',
      judgment: 'Use it: "always"\n— unless the manager says otherwise',
      related: [travel.slug],
      body: `## 第一天\n\n新员工第一天领取工牌、电脑和储物柜钥匙，然后阅读 [[${travel.slug}]]。`,
    });
    ledger = await seed.entry([rawIds['Docs/README.md']!], {
      type: 'entity',
      entityType: 'system',
      title: '- "Ledger" #1:\nthe system',
      summary: 'The system that records every sale: "the ledger"',
      body: '## What it is\n\nThe ledger system records every sale of the shop, one line per sale.\n',
    });
    const hidden = await seed.entry([rawIds['withdrawn/cited.md']!], {
      type: 'concept',
      title: 'Loyalty points',
      summary: 'How loyalty points are earned',
      body: '## Earning\n\nThe loyalty scheme gives one point for every yuan a customer spends in the shop.\n',
    });

    // The entry was written from revision 1 of this source; the export holds revision 2.
    await seed.source('policy/travel.md', TRAVEL_UPDATED);
    await seed.archive('withdrawn/old.md');
    await seed.archive('withdrawn/cited.md');
    assert.equal((await server.api('GET', `/api/v1/spaces/${manual}/wiki/${hidden.wikiId}`, { token: reader })).status, 404);

    await seeding(server, handbook, 'handbook', outsider).source('secret/plan.md', '# Plan\n\nThe xylophonist rehearsal moves to Thursday.\n');
  });
  after(async () => {
    await server.stop();
  });
  beforeEach(() => {
    sandbox = makeSandbox();
    sandbox.saveLogin({ url, token: reader });
  });
  afterEach(() => sandbox.remove());

  it('writes every active source and entry with a read-only token, and the manifest that lists them', async () => {
    const dir = sandbox.path('backups', 'manual');
    const result = await cli(['export', '--out', dir, '--json']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
    const manifest = manifestOf(dir);
    assert.deepEqual(JSON.parse(result.stdout), { dir, manifest });

    assert.deepEqual(Object.keys(manifest), ['format', 'exportedAt', 'server', 'space', 'raws', 'wikis', 'skipped']);
    assert.equal(manifest.format, 'llmwiki-export/v1');
    assert.equal(manifest.exportedAt, '2026-11-22T08:00:00.000Z');
    assert.deepEqual(manifest.server, { version: (await server.api('GET', '/api/v1/meta')).body.serverVersion });
    assert.deepEqual(manifest.space, { id: manual, name: 'manual' });
    assert.deepEqual(manifest.skipped, []);

    // Neither the archived sources nor the entry that was hidden with one of them.
    assert.deepEqual(
      manifest.raws.map((raw: { path: string; file: string; rev: number }) => [raw.path, raw.file, raw.rev]),
      [
        ['Docs/README.md', 'raw/Docs/README.md', 1],
        ['Q&A: what? "why".md', 'raw/Q&A%3A what%3F %22why%22.md', 1],
        ['docs/readme.md', 'raw/docs--2/readme.md', 1],
        ['notes/deep/inside/uncompiled.md', 'raw/notes/deep/inside/uncompiled.md', 1],
        ['policy', 'raw/policy--2', 1],
        ['policy/travel-extra.md', 'raw/policy/travel-extra.md', 1],
        ['policy/travel.md', 'raw/policy/travel.md', 2],
        ['指南/新员工 入职.md', 'raw/指南/新员工 入职.md', 1],
      ],
    );
    assert.deepEqual(manifest.wikis, [
      { wikiId: ledger.wikiId, slug: '"ledger"-1:-the-system', rev: 1, type: 'entity', file: 'wiki/%22ledger%22-1%3A-the-system.md' },
      { wikiId: onboarding.wikiId, slug: '入职第一周-checklist', rev: 1, type: 'strategy', file: 'wiki/入职第一周-checklist.md' },
      { wikiId: travel.wikiId, slug: '差旅报销:时限与标准?', rev: 1, type: 'manual', file: 'wiki/差旅报销%3A时限与标准%3F.md' },
    ]);
    // Nothing but what the manifest lists: no directory for what was left out, no file under another name.
    const listed = [...manifest.raws, ...manifest.wikis].map((item: { file: string }) => item.file);
    assert.deepEqual(tree(dir), ['export.json', ...listed].sort());

    // Every source is, byte for byte, what the server stores.
    for (const raw of manifest.raws as Array<{ rawId: string; path: string; rev: number; sha256: string; bytes: number; file: string }>) {
      const stored: RawDetail = (await server.api('GET', `/api/v1/spaces/${manual}/raw/${raw.rawId}`, { token: reader })).body;
      const written = readFileSync(join(dir, ...raw.file.split('/')));
      assert.equal(sha256(written), stored.contentHash, raw.path);
      assert.ok(written.equals(Buffer.from(stored.body, 'utf8')), raw.path);
      assert.deepEqual([raw.rawId, raw.rev, raw.sha256, raw.bytes], [rawIds[raw.path], stored.rev, stored.contentHash, written.length], raw.path);
    }
    assert.equal(readFileSync(join(dir, 'raw', 'policy', 'travel.md'), 'utf8'), TRAVEL_UPDATED);
    assert.equal(readFileSync(join(dir, 'raw', '指南', '新员工 入职.md'), 'utf8'), ONBOARDING);
    assert.equal(readFileSync(join(dir, 'raw', 'notes', 'deep', 'inside', 'uncompiled.md'), 'utf8'), UNCOMPILED);
    const uncompiled: RawDetail = (await server.api('GET', `/api/v1/spaces/${manual}/raw/${rawIds['notes/deep/inside/uncompiled.md']}`, { token: reader })).body;
    assert.equal(uncompiled.compiled, false);

    // Every entry is its front matter and then the stored body, to the last character.
    const entry = (file: string) => readFrontMatter(readFileSync(join(dir, ...file.split('/')), 'utf8'));
    const written = entry('wiki/差旅报销%3A时限与标准%3F.md');
    assert.deepEqual(written.meta, {
      wikiId: travel.wikiId,
      rev: 1,
      slug: '差旅报销:时限与标准?',
      type: 'manual',
      title: '差旅报销：时限与标准？',
      aliases: ['出差报销', '报销: "差旅"'],
      summary: '出差报销的时限和海外审批',
      related: [],
      // The revision the entry was written from, not the one the export holds.
      sources: [
        { path: 'policy/travel-extra.md', rawId: rawIds['policy/travel-extra.md'], rev: 1 },
        { path: 'policy/travel.md', rawId: rawIds['policy/travel.md'], rev: 1 },
      ],
    });
    assert.deepEqual(Object.keys(written.meta), ['wikiId', 'rev', 'slug', 'type', 'title', 'aliases', 'summary', 'related', 'sources']);
    assert.equal(written.body, travel.body);
    assert.ok(!written.body.endsWith('\n') && written.body.includes('\n---\n'), 'a body that tests where the front matter ends');

    const strategy = entry('wiki/入职第一周-checklist.md');
    assert.deepEqual(strategy.meta, {
      wikiId: onboarding.wikiId,
      rev: 1,
      slug: '入职第一周-checklist',
      type: 'strategy',
      title: '入职第一周 checklist',
      aliases: [],
      summary: '新员工第一天要领的东西',
      evidence: 'verified',
      judgment: 'Use it: "always"\n— unless the manager says otherwise',
      related: ['差旅报销:时限与标准?'],
      sources: [{ path: '指南/新员工 入职.md', rawId: rawIds['指南/新员工 入职.md'], rev: 1 }],
    });
    assert.equal(strategy.body, onboarding.body);

    const entity = entry('wiki/%22ledger%22-1%3A-the-system.md');
    assert.deepEqual(entity.meta, {
      wikiId: ledger.wikiId,
      rev: 1,
      slug: '"ledger"-1:-the-system',
      type: 'entity',
      entityType: 'system',
      title: '- "Ledger" #1:\nthe system',
      aliases: [],
      summary: 'The system that records every sale: "the ledger"',
      related: [],
      sources: [{ path: 'Docs/README.md', rawId: rawIds['Docs/README.md'], rev: 1 }],
    });
    assert.equal(entity.body, ledger.body);

    if (!WINDOWS) {
      for (const path of tree(dir)) assert.equal(modeOf(join(dir, path)), 0o600, path);
      for (const directory of ['', 'raw', 'raw/Docs', 'raw/docs--2', 'raw/notes/deep/inside', 'raw/指南', 'wiki']) {
        assert.equal(modeOf(join(dir, directory)), 0o700, directory);
      }
    }
  });

  it('says what it wrote', async () => {
    const dir = sandbox.path('out');
    const result = await cli(['export', '--out', dir, '--space', 'manual']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      result.stdout,
      [
        `Exported space manual (${manual}) to ${dir}`,
        '  8 sources in raw/, 3 wiki entries in wiki/',
        '  5 files are named differently from the path or slug, to be safe on every file system; export.json lists both',
        '',
      ].join('\n'),
    );
    assert.equal(result.stderr, '');
    assert.equal(manifestOf(dir).raws.length, 8);

    // The space may be given by id as well, and an empty directory is as good as none.
    const again = sandbox.path('again');
    mkdirSync(again);
    const byId = await cli(['export', '--out', again, '--space', manual, '--json']);
    assert.equal(byId.code, 0, byId.stderr);
    assert.deepEqual(JSON.parse(byId.stdout).manifest, manifestOf(dir));
  });

  it('refuses a directory that is not empty, or not a directory, before it asks the server anything', async () => {
    const taken = sandbox.path('taken');
    sandbox.write('taken/notes.txt', 'mine');
    const file = sandbox.write('a-file', 'mine');
    const before = requests();
    assert.ok(before > 0, 'the requests that filled the space were counted');

    const notEmpty = await cli(['export', '--out', taken]);
    assert.equal(notEmpty.code, 1);
    assert.equal(notEmpty.stdout, '');
    assert.equal(
      notEmpty.stderr,
      `error: ${taken} is not empty, and an export never overwrites or adds to what is there; choose a directory that is empty or does not exist yet (dir_not_empty)\n`,
    );
    const asJson = await cli(['export', '--out', taken, '--json']);
    assert.equal(asJson.code, 1);
    assert.equal(JSON.parse(asJson.stderr).code, 'dir_not_empty');
    assert.equal(asJson.stderr.trim().split('\n').length, 1);

    const notDirectory = await cli(['export', '--out', file]);
    assert.equal(notDirectory.code, 1);
    assert.match(notDirectory.stderr, /^error: .*a-file exists and is not a directory \(file_error\)\n$/);

    // Not even a login is needed to be told.
    sandbox.remove();
    sandbox = makeSandbox();
    sandbox.write('taken/notes.txt', 'mine');
    const loggedOut = await cli(['export', '--out', sandbox.path('taken')]);
    assert.match(loggedOut.stderr, /\(dir_not_empty\)\n$/);

    assert.equal(requests(), before, 'no request was made');
    assert.deepEqual(tree(sandbox.path('taken')), ['notes.txt']);
    assert.equal(readFileSync(sandbox.path('taken', 'notes.txt'), 'utf8'), 'mine');
  });

  it('refuses a symbolic link as its directory', { skip: WINDOWS }, async () => {
    const elsewhere = sandbox.path('elsewhere');
    mkdirSync(elsewhere);
    const link = sandbox.path('link');
    symlinkSync(elsewhere, link);
    const before = requests();

    for (const out of [link, `${link}/`]) {
      const result = await cli(['export', '--out', out]);
      assert.equal(result.code, 1, out);
      assert.equal(result.stderr, `error: ${link} is a symbolic link, and an export does not follow links; name the directory it should be written into (file_error)\n`);
    }
    assert.equal(requests(), before, 'no request was made');
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.ok(lstatSync(link).isSymbolicLink());
  });

  it('exports only a space the token is granted', async () => {
    const dir = sandbox.path('out');
    const byName = await cli(['export', '--out', dir, '--space', 'handbook']);
    assert.equal(byName.code, 1);
    assert.match(byName.stderr, /^error: this token has no space named "handbook"\. Granted spaces: manual \(read\) \(space_not_found\)\n/);

    const byId = await cli(['export', '--out', dir, '--space', handbook, '--json']);
    assert.equal(byId.code, 1);
    assert.equal(JSON.parse(byId.stderr).code, 'forbidden');
    assert.doesNotMatch(byId.stderr, /incomplete/);
    assert.ok(!existsSync(dir), 'nothing is created for an export that never started');

    // Each agent gets its own space and nothing of the other.
    const theirs = await run(sandbox, ['export', '--out', dir, '--json'], { env: { LLMWIKI_TOKEN: outsider } });
    assert.equal(theirs.code, 0, theirs.stderr);
    assert.deepEqual(tree(dir), ['export.json', 'raw/secret/plan.md', 'wiki/']);
    assert.deepEqual(manifestOf(dir).space, { id: handbook, name: 'handbook' });
    const mine = await cli(['export', '--out', sandbox.path('mine'), '--json']);
    assert.ok(!tree(sandbox.path('mine')).some((file) => file.includes('secret')));
    assert.doesNotMatch(mine.stdout, /xylophonist|secret/);
  });

  it('skips what is withdrawn after the listing, reports it, and exports what changed as it is now', async () => {
    const volatile = await server.createSpace('volatile');
    const writer = (await server.createAgent('codex-v', { space: 'volatile', role: 'write' })).token.token;
    const watcher = (await server.createAgent('claude-v', { space: 'volatile', role: 'read' })).token.token;
    const seed = seeding(server, volatile, 'volatile', writer);
    const same = '# Opening hours\n\nThe shop opens at nine every day.\n';
    const kept = await seed.source('kept/same.md', same);
    const changed = await seed.source('kept/changed.md', '# Returns\n\nReturns are accepted within 7 days.\n');
    const plain = await seed.source('gone/plain.md', '# Stocktake\n\nCount every shelf twice.\n');
    const cited = await seed.source('gone/cited.md', '# Gift cards\n\nA gift card is valid for three years.\n');
    const keptEntry = await seed.entry([kept], {
      type: 'concept',
      title: 'Opening hours',
      summary: 'When the shop is open',
      body: '## Hours\n\nThe shop opens at nine every day, weekends and holidays included.\n',
    });
    const goneEntry = await seed.entry([cited], {
      type: 'concept',
      title: 'Gift cards',
      summary: 'How long a gift card lasts',
      body: '## Validity\n\nA gift card is valid for three years from the day it was bought.\n',
    });

    const later = '# Returns\n\nReturns are accepted within 14 days, with the receipt.\n';
    const proxy = await startProxy(server.server.port, async () => {
      await seed.archive('gone/plain.md');
      await seed.archive('gone/cited.md');
      await seed.source('kept/changed.md', later);
    });
    const dir = sandbox.path('out');
    let result;
    try {
      // The saved token belongs to the server's own address, so the proxy needs the token given explicitly.
      result = await run(sandbox, ['export', '--out', dir, '--url', proxy.url], { env: { LLMWIKI_TOKEN: watcher } });
    } finally {
      await proxy.close();
    }
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      result.stdout,
      [
        `Exported space volatile (${volatile}) to ${dir}`,
        '  2 sources in raw/, 1 wiki entry in wiki/',
        '  Skipped 3 items that stopped being available while the export ran:',
        `    source gone/cited.md (${cited})`,
        `    source gone/plain.md (${plain})`,
        `    wiki entry gift-cards (${goneEntry.wikiId})`,
        '',
      ].join('\n'),
    );

    const manifest = manifestOf(dir);
    assert.deepEqual(manifest.skipped, [
      { kind: 'raw', rawId: cited, path: 'gone/cited.md', reason: 'not_found' },
      { kind: 'raw', rawId: plain, path: 'gone/plain.md', reason: 'not_found' },
      { kind: 'wiki', wikiId: goneEntry.wikiId, slug: 'gift-cards', reason: 'not_found' },
    ]);
    assert.deepEqual(manifest.raws, [
      { rawId: changed, path: 'kept/changed.md', rev: 2, sha256: sha256(later), bytes: Buffer.byteLength(later), file: 'raw/kept/changed.md' },
      { rawId: kept, path: 'kept/same.md', rev: 1, sha256: sha256(same), bytes: Buffer.byteLength(same), file: 'raw/kept/same.md' },
    ]);
    assert.deepEqual(manifest.wikis, [{ wikiId: keptEntry.wikiId, slug: 'opening-hours', rev: 1, type: 'concept', file: 'wiki/opening-hours.md' }]);
    assert.deepEqual(tree(dir), ['export.json', 'raw/kept/changed.md', 'raw/kept/same.md', 'wiki/opening-hours.md']);
    assert.equal(readFileSync(join(dir, 'raw', 'kept', 'changed.md'), 'utf8'), later);
  });
});

describe('export under the request limit of a real server', () => {
  const SOURCES = 30;
  const LIMIT = 20;
  let server: TestServer;
  let reader: string;
  let sandbox: Sandbox;
  // The limiter reads this clock. Moving it is how the waits the CLI asks for pass without waiting.
  let skipped = 0;

  before(async () => {
    const realNow = performance.now.bind(performance);
    mock.method(performance, 'now', () => realNow() + skipped);
    server = await startTestServer({ requestsPerMinute: LIMIT });
    const space = await server.createSpace('archive');
    const writer = (await server.createAgent('codex-a', { space: 'archive', role: 'write' })).token.token;
    reader = (await server.createAgent('claude-b', { space: 'archive', role: 'read' })).token.token;
    for (let index = 0; index < SOURCES; index += 1) {
      const stored = await server.api('PUT', `/api/v1/spaces/${space}/raw/by-path`, {
        token: writer,
        body: { path: `shelf/${String(index).padStart(2, '0')}.md`, body: `# Shelf ${index}\n\nBooks on shelf ${index}.\n`, expectedRev: 0, expectedStateSeq: 0 },
      });
      assert.equal(stored.status, 200, stored.text);
      // The writer is limited too: a minute passes before it runs out.
      if (index % 10 === 9) skipped += 60_000;
    }
    sandbox = makeSandbox();
    sandbox.saveLogin({ url: `http://127.0.0.1:${server.server.port}`, token: reader });
  });
  after(async () => {
    mock.restoreAll();
    sandbox.remove();
    await server.stop();
  });

  it('waits as long as the server asks and goes on, instead of failing', async () => {
    const refused = (): number => server.logs.filter((line) => line.includes('"status":429')).length;
    const before = refused();
    const dir = sandbox.path('out');
    const result = await run(sandbox, ['export', '--out', dir, '--json'], { onSleep: (ms) => void (skipped += ms) });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');

    // More requests than a minute allows: the listings and one request for every source.
    assert.ok(SOURCES + 3 > LIMIT && refused() > before, 'the limit was reached');
    assert.equal(result.sleeps.length, refused() - before, 'one wait for every refusal');
    assert.ok(result.sleeps.every((ms) => ms >= 1000), `waits of ${[...new Set(result.sleeps)].join(', ')} ms`);
    const manifest = manifestOf(dir);
    assert.equal(manifest.raws.length, SOURCES);
    assert.deepEqual(manifest.skipped, []);
    for (const raw of manifest.raws) assert.equal(sha256(readFileSync(join(dir, ...raw.file.split('/')))), raw.sha256);
  });
});

// ---- A server that follows the contract only as far as a test lets it ----

interface Scripted {
  raws: Array<Record<string, unknown>>;
  wikis: Array<Record<string, unknown>>;
  /** Sources per page of the listing. */
  pageSize?: number;
}

function source(rawId: string, path: string, body: string = `# ${rawId}\n\nText of ${rawId}.\n`): Record<string, unknown> {
  return { rawId, path, title: rawId, rev: 1, stateSeq: 1, contentHash: sha256(body), bytes: Buffer.byteLength(body), updatedAt: '2026-11-01T00:00:00.000Z', compiled: false, bodyRev: 1, body };
}

function entry(wikiId: string, slug: string): Record<string, unknown> {
  return {
    wikiId,
    slug,
    type: 'concept',
    title: slug,
    summary: `About ${wikiId}`,
    rev: 1,
    stateSeq: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
    entityType: null,
    aliases: [],
    evidence: null,
    judgment: null,
    body: `Body of ${wikiId}.`,
    rulesVersion: 'default-v1',
    author: { name: 'codex-a', ownerNote: '' },
    sources: [],
    outLinks: [],
    inLinks: [],
  };
}

/** Serves `content` the way the real endpoints do; `first` may answer a request in their place. */
function serving(content: Scripted, first: FakeHandler = () => undefined): FakeHandler {
  const space = `/api/v1/spaces/${SPACE_ID}`;
  return async (request) => {
    const special = await first(request);
    if (special !== undefined) return special;
    if (request.method !== 'GET') return undefined;
    if (request.pathname === '/api/v1/spaces') return { body: { spaces: [{ id: SPACE_ID, name: 'manual', role: 'read' }] } };
    if (request.pathname === `${space}/raw`) {
      const size = content.pageSize ?? content.raws.length;
      const start = Number(request.query.get('cursor') ?? '0');
      const end = start + size;
      const summaries = content.raws.slice(start, end).map(({ body: _body, bodyRev: _bodyRev, ...summary }) => summary);
      return { body: { items: summaries, nextCursor: end < content.raws.length ? String(end) : null } };
    }
    if (request.pathname === `${space}/wiki`) return { body: { items: content.wikis, nextCursor: null } };
    const id = decodeURIComponent(request.pathname.slice(request.pathname.lastIndexOf('/') + 1));
    if (request.pathname.startsWith(`${space}/raw/`)) {
      const found = content.raws.find((raw) => raw['rawId'] === id);
      return found ? { body: found } : failure('not_found', 'No such source in this space');
    }
    if (request.pathname.startsWith(`${space}/wiki/`)) {
      const found = content.wikis.find((wiki) => wiki['wikiId'] === id);
      return found ? { body: found } : failure('not_found', 'No such wiki entry in this space');
    }
    return undefined;
  };
}

describe('export against a scripted server', () => {
  let sandbox: Sandbox;
  let server: FakeServer | undefined;
  let dir: string;

  async function serve(handler: FakeHandler): Promise<FakeServer> {
    server = await startFakeServer(handler);
    sandbox.saveLogin({ url: server.url, token: TOKEN });
    return server;
  }
  const limited: FakeReply = {
    status: 429,
    body: { code: 'rate_limited', message: 'Too many requests with this token; retry in about 2 s', retryable: true, details: { retryAfterSeconds: 2, limitPerMinute: 300 } },
    headers: { 'retry-after': '2' },
  };

  beforeEach(() => {
    sandbox = makeSandbox();
    dir = sandbox.path('out');
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    sandbox.remove();
  });

  it('follows both listings to their last page', async () => {
    const raws = ['a', 'b', 'c', 'd', 'e'].map((name) => source(`r_${name}`, `${name}.md`));
    const fake = await serve(serving({ raws, wikis: [entry('w_1', 'one')], pageSize: 2 }));
    const result = await run(sandbox, ['export', '--out', dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(tree(dir), ['export.json', 'raw/a.md', 'raw/b.md', 'raw/c.md', 'raw/d.md', 'raw/e.md', 'wiki/one.md']);
    const listings = fake.calls().filter((call) => call.pathname.endsWith('/raw'));
    assert.deepEqual(listings.map((call) => call.query.get('cursor')), [null, '2', '4']);
    assert.ok(listings.every((call) => call.query.get('limit') === '500'));
    assert.ok(fake.calls().every((call) => call.method === 'GET'), 'an export only reads');
  });

  it('keeps what the server calls a path inside the directory, and gives every file a name of its own', async () => {
    const nul = String.fromCharCode(0);
    const raws = [
      source('r_01', '../../outside.md'),
      source('r_02', '/abs/outside.md'),
      source('r_03', 'C:\\outside.md'),
      source('r_04', '..\\..\\outside.md'),
      source('r_05', `nul${nul}byte.md`),
      source('r_06', 'CON'),
      source('r_07', 'same/path.md'),
      source('r_08', 'same/path.md'),
      source('r_09', `${'长'.repeat(100)}/${'x'.repeat(300)}.md`),
      source('r_10', 'trailing./dot .md '),
    ];
    const wikis = [entry('w_1', '../../escape'), entry('w_2', 'a/b'), entry('w_3', 'A/B'), entry('w_4', 'nul')];
    await serve(serving({ raws: [...raws].reverse(), wikis: [...wikis].reverse() }));
    const result = await run(sandbox, ['export', '--out', dir, '--json']);
    assert.equal(result.code, 0, result.stderr);

    const manifest = manifestOf(dir);
    const long = manifest.raws.find((raw: { rawId: string }) => raw.rawId === 'r_09').file;
    assert.match(long, /^raw\/长{81}~[0-9a-f]{10}\/x{241}~[0-9a-f]{10}\.md$/);
    assert.deepEqual(
      Object.fromEntries(manifest.raws.map((raw: { path: string; rawId: string; file: string }) => [raw.rawId, [raw.path, raw.file]])),
      {
        r_01: ['../../outside.md', 'raw/.%2E/.%2E/outside.md'],
        r_02: ['/abs/outside.md', 'raw/abs/outside.md'],
        r_03: ['C:\\outside.md', 'raw/C%3A%5Coutside.md'],
        r_04: ['..\\..\\outside.md', 'raw/..%5C..%5Coutside.md'],
        r_05: [`nul${nul}byte.md`, 'raw/nul%00byte.md'],
        r_06: ['CON', 'raw/CO%4E'],
        r_07: ['same/path.md', 'raw/same/path.md'],
        r_08: ['same/path.md', 'raw/same/path--2.md'],
        r_09: [`${'长'.repeat(100)}/${'x'.repeat(300)}.md`, long],
        r_10: ['trailing./dot .md ', 'raw/trailing%2E/dot .md%20'],
      },
    );
    assert.deepEqual(
      manifest.wikis.map((wiki: { slug: string; file: string }) => [wiki.slug, wiki.file]),
      [
        ['../../escape', 'wiki/..%2F..%2Fescape.md'],
        ['A/B', 'wiki/A%2FB.md'],
        ['a/b', 'wiki/a%2Fb--2.md'],
        ['nul', 'wiki/nu%6C.md'],
      ],
    );
    // Everything that was written is in the directory, and nothing else appeared next to it.
    const listed = [...manifest.raws, ...manifest.wikis].map((item: { file: string }) => item.file);
    assert.deepEqual(tree(dir), ['export.json', ...listed].sort());
    assert.deepEqual(readdirSync(sandbox.root).sort(), ['config', 'home', 'out']);
    assert.equal(readFileSync(join(dir, 'raw', 'same', 'path--2.md'), 'utf8'), '# r_08\n\nText of r_08.\n');
  });

  it('keeps asking while the request limit is the only thing in the way, longer than the client alone would', async () => {
    const raws = [source('r_1', 'a.md'), source('r_2', 'b.md'), source('r_3', 'c.md')];
    let refusals = 7;
    const fake = await serve(serving({ raws, wikis: [] }, (request) => (request.pathname.endsWith('/raw/r_2') && refusals-- > 0 ? limited : undefined)));
    const result = await run(sandbox, ['export', '--out', dir]);
    assert.equal(result.code, 0, result.stderr);
    // Five attempts of the client, a wait of the export's own, and three attempts more.
    assert.deepEqual(result.sleeps, [2000, 2000, 2000, 4000, 2000, 2000, 2000]);
    assert.equal(fake.calls().filter((call) => call.pathname.endsWith('/raw/r_2')).length, 8);
    assert.equal(result.stderr.match(/^retrying in \d s: Too many requests/gm)?.length, 6);
    assert.equal(result.stderr.match(/^still over the request limit; going on in 2 s$/gm)?.length, 1);
    assert.deepEqual(tree(dir), ['export.json', 'raw/a.md', 'raw/b.md', 'raw/c.md', 'wiki/']);

    // With --json, standard error stays empty however long it takes.
    refusals = 7;
    const quiet = await run(sandbox, ['export', '--out', sandbox.path('quiet'), '--json']);
    assert.deepEqual([quiet.code, quiet.stderr, quiet.sleeps.length], [0, '', 7]);
  });

  it('gives up on a limit that never lifts, and says that the export is incomplete', async () => {
    const raws = [source('r_1', 'a.md'), source('r_2', 'b.md')];
    const fake = await serve(serving({ raws, wikis: [] }, (request) => (request.pathname.endsWith('/raw/r_2') ? limited : undefined)));
    const result = await run(sandbox, ['export', '--out', dir, '--json']);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr);
    assert.equal(error.code, 'rate_limited');
    assert.equal(error.retryable, true);
    assert.equal(
      error.message,
      `Too many requests with this token; retry in about 2 s. The export in ${dir} is incomplete: it has no export.json. Delete the directory and run the export again`,
    );
    assert.equal(fake.calls().filter((call) => call.pathname.endsWith('/raw/r_2')).length, 150);
    assert.deepEqual(tree(dir), ['raw/a.md', 'wiki/']);
  });

  it('stops at a failure half-way and leaves no manifest behind', async () => {
    const raws = [source('r_1', 'a.md'), source('r_2', 'b.md'), source('r_3', 'c.md')];
    await serve(serving({ raws, wikis: [entry('w_1', 'one')] }, (request) => (request.pathname.endsWith('/raw/r_2') ? failure('forbidden', 'You do not have access to this space') : undefined)));
    const result = await run(sandbox, ['export', '--out', dir]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(
      result.stderr,
      /^error: You do not have access to this space\. The export in .*out is incomplete: it has no export\.json\. Delete the directory and run the export again \(forbidden\)\n/,
    );
    assert.deepEqual(tree(dir), ['raw/a.md', 'wiki/']);

    // What is left behind is refused by the next run, not completed or overwritten.
    const again = await run(sandbox, ['export', '--out', dir]);
    assert.match(again.stderr, /\(dir_not_empty\)\n$/);
  });

  it('does not write text that fails the checksum the server gives for it', async () => {
    const damaged = { ...source('r_2', 'b.md'), contentHash: sha256('something else') };
    await serve(serving({ raws: [source('r_1', 'a.md'), damaged], wikis: [] }));
    const result = await run(sandbox, ['export', '--out', dir, '--json']);
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.equal(error.code, 'bad_response');
    assert.match(error.message, /^the text of "b\.md" does not match the checksum the server gives for it\. The export in .* is incomplete/);
    assert.deepEqual(tree(dir), ['raw/a.md', 'wiki/']);
  });

  it('writes nothing when a listing cannot be used', async () => {
    const cases: Array<[Scripted, RegExp]> = [
      [{ raws: [source('r_1', 'a.md'), { ...source('r_2', 'b.md'), path: 7 }], wikis: [] }, /the server sent a list of sources this CLI cannot read/],
      [{ raws: [source('r_1', 'a.md'), source('r_1', 'b.md')], wikis: [] }, /the server sent a list of sources this CLI cannot read/],
      [{ raws: [], wikis: [entry('w_1', 'one'), { ...entry('w_2', 'two'), slug: null }] }, /the server sent a list of wiki entries this CLI cannot read/],
    ];
    for (const [content, message] of cases) {
      await server?.close();
      await serve(serving(content));
      const result = await run(sandbox, ['export', '--out', dir]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, message);
      assert.match(result.stderr, /\(bad_response\)\n$/);
      assert.doesNotMatch(result.stderr, /incomplete/);
      assert.ok(!existsSync(dir));
    }
  });

  it('skips what is served under another path than it was listed with', async () => {
    const raws = [source('r_1', 'a.md'), source('r_2', 'b.md')];
    const wikis = [entry('w_1', 'one')];
    await serve(
      serving({ raws, wikis }, (request) => {
        if (request.pathname.endsWith('/raw/r_2')) return { body: source('r_2', 'moved/b.md') };
        if (request.pathname.endsWith('/wiki/w_1')) return { body: entry('w_1', 'renamed') };
        return undefined;
      }),
    );
    const result = await run(sandbox, ['export', '--out', dir, '--json']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(manifestOf(dir).skipped, [
      { kind: 'raw', rawId: 'r_2', path: 'b.md', reason: 'moved' },
      { kind: 'wiki', wikiId: 'w_1', slug: 'one', reason: 'moved' },
    ]);
    assert.deepEqual(tree(dir), ['export.json', 'raw/a.md', 'wiki/']);
  });
});
