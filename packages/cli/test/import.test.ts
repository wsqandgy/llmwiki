import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { RawImportResponse, RawSummary } from '@llmwiki/contracts';

import {
  SPACE_ID,
  TOKEN,
  failure,
  makeSandbox,
  run,
  startFakeServer,
  type FakeReply,
  type FakeServer,
  type Recorded,
  type Sandbox,
} from './support.ts';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function summary(path: string, body: string, rev: number, stateSeq: number): RawSummary {
  return {
    rawId: `r_${sha256(path).slice(0, 16)}`,
    path,
    title: path,
    rev,
    stateSeq,
    contentHash: sha256(body),
    bytes: Buffer.byteLength(body),
    updatedAt: '2026-01-01T00:00:00.000Z',
    compiled: false,
    tags: [],
  };
}

function storedAs(outcome: RawImportResponse['outcome'], request: Recorded, rev: number): FakeReply {
  const { path, body } = request.json as { path: string; body: string };
  return { body: { outcome, rawId: `r_${sha256(path).slice(0, 16)}`, path, title: path, rev, stateSeq: rev, contentHash: sha256(body) } };
}

/** `raw import` against a server whose answers are scripted, to pin down what is sent and when. */
describe('raw import, request by request', () => {
  let sandbox: Sandbox;
  let server: FakeServer;
  /** Pages of the listing, served in order. */
  let pages: Array<{ items: RawSummary[]; nextCursor: string | null }>;
  /** Answers to uploads, by path; a path without an entry is created. */
  let answers: Record<string, FakeReply[]>;

  const listings = (): Recorded[] => server.calls().filter((call) => call.method === 'GET' && call.pathname.endsWith('/raw'));
  const puts = (path?: string): Recorded[] =>
    server.calls().filter((call) => call.method === 'PUT' && (path === undefined || call.json.path === path));

  beforeEach(async () => {
    sandbox = makeSandbox();
    pages = [{ items: [], nextCursor: null }];
    answers = {};
    let served = 0;
    server = await startFakeServer((request) => {
      if (request.pathname === '/api/v1/spaces') return { body: { spaces: [{ id: SPACE_ID, name: 'manual', role: 'write' }] } };
      if (request.method === 'GET' && request.pathname === `/api/v1/spaces/${SPACE_ID}/raw`) {
        const page = pages[Math.min(served, pages.length - 1)]!;
        served += 1;
        return { body: page };
      }
      if (request.method === 'PUT' && request.pathname === `/api/v1/spaces/${SPACE_ID}/raw/by-path`) {
        return answers[request.json.path as string]?.shift() ?? storedAs('created', request, 1);
      }
      return undefined;
    });
    sandbox.saveLogin({ url: server.url, token: TOKEN });
  });
  afterEach(async () => {
    await server.close();
    sandbox.remove();
  });

  it('reads the whole listing once and keeps the versions it found there through every retry', async () => {
    sandbox.write('docs/a.md', '# A\r\n\r\nchanged locally\r\n');
    sandbox.write('docs/b.md', '# B\n\nsame as on the server\n');
    sandbox.write('docs/c.md', '# C\n\nnew\n');
    pages = [
      { items: [summary('a.md', '# A\n\nold\n', 3, 5)], nextCursor: 'cGFnZTI' },
      { items: [summary('b.md', '# B\n\nsame as on the server\n', 1, 2)], nextCursor: null },
    ];
    answers = { 'a.md': [failure('busy', 'The database is busy; retry shortly'), 'drop'] };
    answers['a.md']!.push({ body: { outcome: 'updated', rawId: 'r_000000000000000a', path: 'a.md', title: 'A', rev: 4, stateSeq: 6, contentHash: 'x' } });

    const result = await run(sandbox, ['raw', 'import', sandbox.path('docs')]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      result.stdout,
      'updated    a.md (rev 4, r_000000000000000a)\nunchanged  b.md (rev 1)\ncreated    c.md (rev 1, r_' +
        `${sha256('c.md').slice(0, 16)})\n3 files: 1 created, 1 updated, 1 unchanged, 0 skipped, 0 failed\n`,
    );
    assert.deepEqual(result.sleeps, [500, 1000]);

    // The listing: every page, once, before any upload; never again after a failed attempt.
    assert.deepEqual(listings().map((call) => [call.query.get('limit'), call.query.get('cursor')]), [
      ['500', null],
      ['500', 'cGFnZTI'],
    ]);
    const order = server.calls().map((call) => `${call.method} ${call.pathname.split('/').at(-1)}`);
    assert.deepEqual(order, ['GET spaces', 'GET raw', 'GET raw', 'PUT by-path', 'PUT by-path', 'PUT by-path', 'PUT by-path']);

    const attempts = puts('a.md');
    assert.equal(attempts.length, 3);
    assert.deepEqual(attempts[0]!.json, { path: 'a.md', body: '# A\n\nchanged locally\n', expectedRev: 3, expectedStateSeq: 5 });
    assert.ok(attempts.every((attempt) => attempt.raw.equals(attempts[0]!.raw)), 'a retry sends exactly what the first attempt sent');
    assert.deepEqual(puts('c.md')[0]!.json, { path: 'c.md', body: '# C\n\nnew\n', expectedRev: 0, expectedStateSeq: 0 });
    assert.deepEqual(puts('b.md'), [], 'an unchanged file is not uploaded');
  });

  it('reports "skipped" when the server turns out to hold the same content already', async () => {
    sandbox.write('docs/a.md', '# A\n\ntext\n');
    answers = { 'a.md': [{ body: { outcome: 'skipped', rawId: 'r_000000000000000a', path: 'a.md', title: 'A', rev: 7, stateSeq: 9, contentHash: 'x' } }] };
    const result = await run(sandbox, ['raw', 'import', sandbox.path('docs')]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'skipped    a.md (rev 7, the server already has this content)\n1 file: 0 created, 0 updated, 0 unchanged, 1 skipped, 0 failed\n');
  });

  it('goes on after a failure that concerns one file only', async () => {
    for (const name of ['a', 'b', 'c']) sandbox.write(`docs/${name}.md`, `# ${name}\n\ntext\n`);
    answers = {
      'a.md': [failure('quota_exceeded', 'This space has used all of its storage quota', { limitBytes: 1000 })],
      'b.md': [failure('version_conflict', '"b.md" changed since this import started', { path: 'b.md', currentRev: 2, currentStateSeq: 2 })],
    };
    const result = await run(sandbox, ['raw', 'import', sandbox.path('docs'), '--json']);
    assert.equal(result.code, 1);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.files.map((file: { path: string; outcome: string }) => [file.path, file.outcome]), [
      ['a.md', 'failed'],
      ['b.md', 'failed'],
      ['c.md', 'created'],
    ]);
    assert.deepEqual(report.files[0].error, {
      code: 'quota_exceeded',
      message: 'This space has used all of its storage quota',
      retryable: false,
      details: { limitBytes: 1000 },
    });
    assert.equal(report.files[1].error.code, 'version_conflict');
    assert.deepEqual(result.sleeps, [], 'neither failure is retried');
    assert.equal(puts().length, 3);
  });

  it('does not keep trying file after file once the server cannot be reached', async () => {
    for (const name of ['a', 'b', 'c']) sandbox.write(`docs/${name}.md`, `# ${name}\n\ntext\n`);
    pages = [{ items: [summary('c.md', '# c\n\ntext\n', 1, 1)], nextCursor: null }];
    answers = { 'a.md': ['drop', 'drop', 'drop', 'drop', 'drop'] };
    const result = await run(sandbox, ['raw', 'import', sandbox.path('docs')]);
    assert.equal(result.code, 1);
    assert.deepEqual(result.sleeps, [500, 1000, 2000, 4000], 'one round of retries, not one per file');
    assert.equal(puts().length, 5);
    const lines = result.stdout.trimEnd().split('\n');
    assert.match(lines[0]!, /^failed {5}a\.md: cannot reach http:\/\/127\.0\.0\.1:\d+: .* \(network_error\)$/);
    assert.match(lines[1]!, /^failed {5}b\.md: not attempted: cannot reach .* \(network_error\)$/);
    // What needs no upload is still reported for what it is.
    assert.equal(lines[2], 'unchanged  c.md (rev 1)');
    assert.equal(lines[3], '3 files: 0 created, 0 updated, 1 unchanged, 0 skipped, 2 failed');
  });

  it('reports two local files that would be the same path in the space', { skip: process.platform === 'win32' }, async () => {
    // On POSIX a backslash is an ordinary character in a file name; in the space it separates directories.
    sandbox.write('docs/sub/note.md', '# In a directory\n');
    sandbox.write('docs/sub\\note.md', '# A backslash in the file name\n');
    const result = await run(sandbox, ['raw', 'import', sandbox.path('docs'), '--json']);
    assert.equal(result.code, 1);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.files.map((file: { path: string; outcome: string }) => [file.path, file.outcome]), [
      ['sub/note.md', 'failed'],
      ['sub/note.md', 'created'],
    ]);
    assert.equal(report.files[0].error.code, 'file_error');
    assert.match(report.files[0].error.message, /sub\\note\.md and .*note\.md map to the same path; rename one of them/);
    assert.equal(puts()[0]!.json.body, '# In a directory\n');
  });
});
