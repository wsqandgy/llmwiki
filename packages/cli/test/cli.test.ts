import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { QueryResponse, SpaceSummary, StatusResponse, WikiDetail, WikiSummary } from '@llmwiki/contracts';

import { CLI_VERSION } from '../src/version.ts';
import {
  META,
  OTHER_SPACE_ID,
  SPACE_ID,
  TOKEN,
  failure,
  makeSandbox,
  run,
  startFakeServer,
  type FakeHandler,
  type FakeServer,
  type Sandbox,
} from './support.ts';

const MANUAL: SpaceSummary = { id: SPACE_ID, name: 'manual', role: 'write' };
const HANDBOOK: SpaceSummary = { id: OTHER_SPACE_ID, name: 'handbook', role: 'read' };

/** Answers `GET /spaces`; everything else goes to `rest`. */
function withSpaces(spaces: SpaceSummary[], rest: FakeHandler = () => undefined): FakeHandler {
  return (request) => (request.method === 'GET' && request.pathname === '/api/v1/spaces' ? { body: { spaces } } : rest(request));
}

describe('command line', () => {
  let sandbox: Sandbox;
  let server: FakeServer | undefined;

  async function serve(handler: FakeHandler, login: { space?: string } = {}): Promise<FakeServer> {
    server = await startFakeServer(handler);
    sandbox.saveLogin({ url: server.url, token: TOKEN, ...login });
    return server;
  }

  beforeEach(() => {
    sandbox = makeSandbox();
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    sandbox.remove();
  });

  describe('usage', () => {
    it('prints help and the version', async () => {
      for (const argv of [['--help'], ['-h'], ['raw', 'import', '--help']]) {
        const result = await run(sandbox, argv);
        assert.equal(result.code, 0);
        assert.match(result.stdout, /^Usage: llmwiki <command>/);
        assert.match(result.stdout, /\nExport\n {2}export --out DIR\n/);
        assert.equal(result.stderr, '');
      }
      const version = await run(sandbox, ['--version']);
      assert.deepEqual([version.code, version.stdout], [0, `${CLI_VERSION}\n`]);
    });

    it('exits with 2 and explains when the command line is wrong', async () => {
      const cases: Array<[string[], RegExp]> = [
        [[], /a command is required/],
        [['frobnicate'], /unknown command "frobnicate"/],
        [['raw'], /"raw" needs one of: import, list, get/],
        [['raw', 'import'], /"raw import" needs FILE_OR_DIR/],
        [['raw', 'import', 'a', 'b'], /"raw import" got an unexpected argument "b"/],
        [['query'], /"query" needs WORDS/],
        [['query', 'x', '--limit', '0'], /--limit must be a whole number from 1 to 30/],
        [['query', 'x', '--limit', '31'], /--limit must be a whole number from 1 to 30/],
        [['status', '--kind', 'everything'], /--kind must be one of: pending_raws, stale_wikis, hidden_wikis/],
        [['status', '--out', 'x'], /--out cannot be used with "status"/],
        [['status', '--frobnicate'], /Unknown option '--frobnicate'/],
        [['raw', 'get'], /exactly one of --path P or --id RAW_ID/],
        [['raw', 'get', '--path', 'a.md', '--id', 'r_1'], /exactly one of --path P or --id RAW_ID/],
        [['raw', 'get', '--id', 'r_1', '--rev', 'two'], /--rev must be a whole number/],
        [['raw', 'list', '--space', 'all'], /"--space all" only works with "query"/],
        [['compile', 'context', '--raw-id', 'r_1'], /--out DIR is required/],
        [['compile', 'context', '--out', 'ctx'], /name what to compile/],
        [['compile', 'apply', '--draft', 'draft'], /--context DIR is required/],
        [['compile', 'apply', '--context', 'ctx'], /--draft DIR is required/],
        [['compile', 'receipt', 'abc'], /REQUEST_ID must be 64 lower-case hexadecimal characters/],
        [['export'], /--out DIR is required/],
        [['export', 'now', '--out', sandbox.path('x')], /"export" got an unexpected argument "now"/],
        [['export', '--out', sandbox.path('x'), '--force'], /--force cannot be used with "export"/],
        [['export', '--out', sandbox.path('x'), '--space', 'all'], /"--space all" only works with "query"/],
        [['skill', 'install'], /--agent must be one of: claude-code, codex, other/],
        [['skill', 'install', '--agent', 'emacs'], /--agent must be one of/],
        [['login', '--url', 'kb.example.com'], /--url: the server URL is not valid/],
        [['status', '--url', 'ftp://kb.example.com'], /--url: the server URL must start with https:\/\/ or http:\/\//],
      ];
      const noServer = await run(sandbox, ['login', '--token-stdin'], { stdin: { text: `${TOKEN}\n` } });
      assert.equal(noServer.code, 2);
      assert.match(noServer.stderr, /^error: --url is required/);
      // A wrong command line is reported as such even before anyone has logged in.
      const notLoggedIn = await run(sandbox, ['raw', 'get', '--rev', '2']);
      assert.equal(notLoggedIn.code, 2);
      assert.match(notLoggedIn.stderr, /^error: give exactly one of --path P or --id RAW_ID/);

      // A login exists, so that these fail for their syntax and not for a missing configuration.
      sandbox.saveLogin({ url: 'http://127.0.0.1:9', token: TOKEN, space: 'manual' });
      for (const [argv, message] of cases) {
        const result = await run(sandbox, argv);
        assert.equal(result.code, 2, argv.join(' '));
        assert.match(result.stderr, message, argv.join(' '));
        assert.match(result.stderr, /^error: /, argv.join(' '));
        assert.match(result.stderr, /Usage: llmwiki <command>/, argv.join(' '));
        assert.equal(result.stdout, '', argv.join(' '));
      }
    });

    it('reports a usage error as one JSON line with --json', async () => {
      const result = await run(sandbox, ['raw', 'import', '--json']);
      assert.equal(result.code, 2);
      assert.deepEqual(JSON.parse(result.stderr), { code: 'usage', message: '"raw import" needs FILE_OR_DIR', retryable: false });
      assert.equal(result.stderr.trim().split('\n').length, 1);
    });
  });

  describe('the access token', () => {
    it('is never taken from the command line', async () => {
      const fake = await serve(withSpaces([MANUAL]));
      const secret = 'lwk_this-must-never-be-echoed-or-used-000000000';
      for (const argv of [
        ['login', '--url', fake.url, '--token', secret],
        ['login', '--url', fake.url, `--token=${secret}`],
        ['spaces', 'list', '--token', secret],
        ['login', '--url', fake.url, secret],
      ]) {
        const result = await run(sandbox, argv, { stdin: 'tty' });
        assert.equal(result.code, 2, argv.join(' '));
        assert.ok(!result.stderr.includes(secret), 'the value is not repeated on the terminal');
        assert.ok(!result.stdout.includes(secret));
      }
      const refused = await run(sandbox, ['login', '--url', fake.url, '--token', secret]);
      assert.match(refused.stderr, /never accepted on the command line/);
      assert.match(refused.stderr, /--token-file FILE or --token-stdin/);
      assert.deepEqual(fake.requests, [], 'nothing was sent');
      assert.equal(JSON.parse(readFileSync(sandbox.configPath, 'utf8')).token, TOKEN, 'the saved login is untouched');
    });

    it('is read from LLMWIKI_TOKEN before the saved login', async () => {
      const fake = await serve(withSpaces([MANUAL]));
      await run(sandbox, ['spaces', 'list']);
      await run(sandbox, ['spaces', 'list'], { env: { LLMWIKI_TOKEN: 'lwk_from-the-environment' } });
      assert.deepEqual(
        fake.calls().map((call) => call.headers.authorization),
        [`Bearer ${TOKEN}`, 'Bearer lwk_from-the-environment'],
      );
    });

    it('stays with the server it was saved for', async () => {
      const saved = await serve(withSpaces([MANUAL]));
      const other = await startFakeServer(withSpaces([HANDBOOK]));
      try {
        const result = await run(sandbox, ['spaces', 'list', '--url', other.url]);
        assert.equal(result.code, 1);
        assert.match(result.stderr, /\(token_missing\)/);
        assert.deepEqual(other.requests, []);
        assert.deepEqual(saved.requests, []);

        const allowed = await run(sandbox, ['spaces', 'list', '--url', other.url], { env: { LLMWIKI_TOKEN: 'lwk_for-the-other' } });
        assert.equal(allowed.code, 0);
        assert.match(allowed.stdout, /handbook/);
      } finally {
        await other.close();
      }
    });
  });

  describe('which server', () => {
    it('follows flags, then the environment, then the saved login', async () => {
      const saved = await serve(withSpaces([MANUAL]));
      const fromEnv = await startFakeServer(withSpaces([HANDBOOK]));
      try {
        const env = { LLMWIKI_URL: fromEnv.url, LLMWIKI_TOKEN: 'lwk_env' };
        assert.match((await run(sandbox, ['spaces', 'list'])).stdout, /manual/);
        assert.match((await run(sandbox, ['spaces', 'list'], { env })).stdout, /handbook/);
        assert.match((await run(sandbox, ['spaces', 'list', '--url', saved.url], { env })).stdout, /manual/);
        assert.equal(saved.calls().length, 2);
        assert.equal(fromEnv.calls().length, 1);
      } finally {
        await fromEnv.close();
      }
    });

    it('refuses to send the token over plain HTTP to another host, before any connection', async () => {
      sandbox.saveLogin({ url: 'http://kb.example.com:8787', token: TOKEN });
      const refused = await run(sandbox, ['spaces', 'list']);
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /^error: refusing to send the access token to http:\/\/kb\.example\.com:8787 over plain http:\/\//);
      assert.match(refused.stderr, /anyone on the network path could read it/);
      assert.match(refused.stderr, /\(insecure_http\)\n$/);
      assert.deepEqual(refused.sleeps, [], 'refused outright, not after failed attempts');

      const viaFlag = await run(sandbox, ['spaces', 'list', '--url', 'http://kb.example.com'], { env: { LLMWIKI_TOKEN: TOKEN }, });
      assert.match(viaFlag.stderr, /\(insecure_http\)/);

      const asJson = await run(sandbox, ['spaces', 'list', '--json']);
      assert.equal(asJson.code, 1);
      assert.equal(JSON.parse(asJson.stderr).code, 'insecure_http');
    });

    it('says how to get started when nothing is configured', async () => {
      const result = await run(sandbox, ['spaces', 'list']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /no server is configured: run "llmwiki login/);
      assert.match(result.stderr, /\(config_missing\)/);
      assert.ok(!existsSync(sandbox.configPath));
    });

    it('stops with an upgrade hint when the server needs a newer CLI', async () => {
      const fake = await serve((request) =>
        request.pathname === '/api/v1/meta' ? { body: { ...META, minCliVersion: '99.0.0' } } : { body: { spaces: [MANUAL] } },
      );
      const result = await run(sandbox, ['spaces', 'list']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /needs llmwiki 99\.0\.0 or newer/);
      assert.match(result.stderr, /Upgrade the CLI/);
      assert.match(result.stderr, /\(cli_too_old\)/);
      assert.deepEqual(fake.calls(), []);
    });
  });

  describe('which space', () => {
    it('uses the only granted space when none is chosen', async () => {
      const fake = await serve(withSpaces([MANUAL], (request) => (request.pathname.endsWith('/raw') ? { body: { items: [], nextCursor: null } } : undefined)));
      const result = await run(sandbox, ['raw', 'list']);
      assert.equal(result.code, 0);
      assert.equal(result.stdout, 'No sources in this space.\n');
      assert.equal(fake.calls().at(-1)!.pathname, `/api/v1/spaces/${SPACE_ID}/raw`);
    });

    it('fails and lists the candidates when several spaces are granted and none is chosen', async () => {
      const fake = await serve(withSpaces([MANUAL, HANDBOOK]));
      const result = await run(sandbox, ['raw', 'list']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /several spaces are available; choose one with --space/);
      assert.match(result.stderr, /manual \(write\), handbook \(read\)/);
      assert.match(result.stderr, /\(space_required\)/);
      assert.deepEqual(fake.calls().map((call) => call.pathname), ['/api/v1/spaces']);

      const asJson = await run(sandbox, ['raw', 'list', '--json']);
      const error = JSON.parse(asJson.stderr);
      assert.equal(error.code, 'space_required');
      assert.deepEqual(error.details.spaces, [MANUAL, HANDBOOK]);
    });

    it('prefers --space to the environment, and the environment to the saved default', async () => {
      const third: SpaceSummary = { id: 's_0000000000000003', name: 'archive', role: 'read' };
      const fake = await serve(
        withSpaces([MANUAL, HANDBOOK, third], (request) => (request.pathname.endsWith('/raw') ? { body: { items: [], nextCursor: null } } : undefined)),
        { space: 'manual' },
      );
      const env = { LLMWIKI_SPACE: 'handbook' };
      await run(sandbox, ['raw', 'list']);
      await run(sandbox, ['raw', 'list'], { env });
      await run(sandbox, ['raw', 'list', '--space', 'Archive'], { env });
      assert.deepEqual(
        fake.calls().filter((call) => call.pathname.endsWith('/raw')).map((call) => call.pathname),
        [`/api/v1/spaces/${SPACE_ID}/raw`, `/api/v1/spaces/${OTHER_SPACE_ID}/raw`, '/api/v1/spaces/s_0000000000000003/raw'],
      );
    });

    it('uses an id as it is, without asking for the list of spaces', async () => {
      const fake = await serve(withSpaces([MANUAL], (request) => (request.pathname.endsWith('/raw') ? { body: { items: [], nextCursor: null } } : undefined)));
      const result = await run(sandbox, ['raw', 'list', '--space', 's_zzzzzzzzzzzzzzzz']);
      assert.equal(result.code, 0);
      assert.deepEqual(fake.calls().map((call) => call.pathname), ['/api/v1/spaces/s_zzzzzzzzzzzzzzzz/raw']);
    });

    it('names the granted spaces when the chosen one is not among them', async () => {
      await serve(withSpaces([MANUAL, HANDBOOK]));
      const result = await run(sandbox, ['raw', 'list', '--space', 'nonesuch']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /no space named "nonesuch"\. Granted spaces: manual \(write\), handbook \(read\) \(space_not_found\)/);
    });

    it('lists spaces with their roles and marks the default', async () => {
      await serve(withSpaces([MANUAL, HANDBOOK]), { space: 'handbook' });
      const result = await run(sandbox, ['spaces', 'list']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /NAME\s+ROLE\s+ID\nmanual\s+write\s+s_0000000000000001\nhandbook\s+read\s+s_0000000000000002\nDefault space: handbook\n/);
      const asJson = await run(sandbox, ['spaces', 'list', '--json']);
      assert.deepEqual(JSON.parse(asJson.stdout), { spaces: [MANUAL, HANDBOOK] });
    });
  });

  describe('errors', () => {
    it('go to stderr as "error: message (code)" with what to do next', async () => {
      await serve(withSpaces([MANUAL], () => failure('forbidden', 'You do not have access to this space')));
      const result = await run(sandbox, ['raw', 'list']);
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      const [first, ...rest] = result.stderr.trimEnd().split('\n');
      assert.equal(first, 'error: You do not have access to this space (forbidden)');
      assert.match(rest.join('\n'), /llmwiki spaces list/);
    });

    it('become one JSON line with --json, details included', async () => {
      const details = { bytes: 11_000_000, limitBytes: 10_485_760 };
      await serve(withSpaces([MANUAL], () => failure('payload_too_large', 'These sources total 11000000 bytes', details)));
      const result = await run(sandbox, ['status', '--json']);
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      assert.ok(result.stderr.endsWith('\n'));
      assert.equal(result.stderr.trim().split('\n').length, 1);
      assert.deepEqual(JSON.parse(result.stderr), {
        code: 'payload_too_large',
        message: 'These sources total 11000000 bytes',
        retryable: false,
        details,
      });
    });

    it('show the details of an error in text form too', async () => {
      await serve(
        withSpaces([MANUAL], () =>
          failure('possible_duplicate', 'An entry on this topic may already exist', {
            candidates: [{ wikiId: 'w_000000000000000a', slug: 'travel-expenses', reason: 'same title' }],
            operation: 0,
          }),
        ),
      );
      const result = await run(sandbox, ['status']);
      assert.match(result.stderr, /^error: An entry on this topic may already exist \(possible_duplicate\)\n/);
      assert.match(result.stderr, / {2}candidates:\n {4}- wikiId=w_000000000000000a, slug=travel-expenses, reason=same title\n/);
      assert.match(result.stderr, / {2}operation: 0\n/);
    });

    it('tell the user to log in again when the token is rejected', async () => {
      await serve(() => failure('unauthenticated', 'A valid access token is required'));
      const result = await run(sandbox, ['spaces', 'list']);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /^error: A valid access token is required \(unauthenticated\)\n {2}Run "llmwiki login"/);
    });

    it('announce retries on stderr, and keep stderr to the final line with --json', async () => {
      const busy = (): FakeHandler => {
        let remaining = 2;
        return withSpaces([MANUAL], (request) => {
          if (!request.pathname.endsWith('/raw')) return undefined;
          remaining -= 1;
          return remaining >= 0 ? failure('busy', 'The database is busy; retry shortly') : { body: { items: [], nextCursor: null } };
        });
      };
      await serve(busy());
      const text = await run(sandbox, ['raw', 'list']);
      assert.equal(text.code, 0);
      assert.deepEqual(text.sleeps, [500, 1000]);
      assert.equal(
        text.stderr,
        'retrying in 0.5 s: The database is busy; retry shortly (busy)\nretrying in 1 s: The database is busy; retry shortly (busy)\n',
      );
      await server!.close();

      await serve(busy());
      const json = await run(sandbox, ['raw', 'list', '--json']);
      assert.equal(json.code, 0);
      assert.deepEqual(json.sleeps, [500, 1000]);
      assert.equal(json.stderr, '');
      assert.deepEqual(JSON.parse(json.stdout), { items: [], nextCursor: null });
    });

    it('report an unreachable server after the retries', async () => {
      const fake = await serve(withSpaces([MANUAL]));
      await fake.close();
      const result = await run(sandbox, ['spaces', 'list', '--json']);
      assert.equal(result.code, 1);
      assert.deepEqual(result.sleeps, [500, 1000, 2000, 4000]);
      const error = JSON.parse(result.stderr);
      assert.equal(error.code, 'network_error');
      assert.equal(error.retryable, true);
    });
  });

  describe('wiki', () => {
    const summary = (n: number): WikiSummary => ({
      wikiId: `w_00000000000000${String(n).padStart(2, '0')}`,
      slug: `entry-${n}`,
      type: 'concept',
      title: `Entry ${n}`,
      summary: `Summary ${n}`,
      rev: n,
      stateSeq: n,
      updatedAt: '2026-01-01T00:00:00.000Z',
      tags: n === 1 ? ['制度/财务'] : [],
    });
    const detail: WikiDetail = {
      ...summary(7),
      slug: '差旅报销',
      title: '差旅报销',
      type: 'entity',
      entityType: 'workflow',
      aliases: ['出差报销', 'travel expenses'],
      evidence: 'in_use',
      judgment: 'Applies to every trip since 2026-01',
      body: '# 差旅报销\n\n提交材料包括行程单和票据，见 [[发票规范]]。\n',
      rulesVersion: 'default-v1',
      author: { name: 'codex-a', ownerNote: 'manual maintainers' },
      sources: [
        { rawId: 'r_000000000000000a', path: 'policy/travel.md', citedRev: 2, currentRev: 3, updated: true },
        { rawId: 'r_000000000000000b', path: 'policy/invoice.md', citedRev: 1, currentRev: 1, updated: false },
      ],
      outLinks: [{ wikiId: 'w_0000000000000008', slug: '发票规范', title: '发票规范', linkType: 'mention' }],
      inLinks: [],
      outRelations: [
        {
          wikiId: 'w_0000000000000009',
          slug: '住宿标准',
          title: '住宿标准',
          type: 'depends_on',
          sources: [{ rawId: 'r_000000000000000a', path: 'policy/travel.md', citedRev: 2 }],
        },
      ],
      inRelations: [{ wikiId: 'w_0000000000000008', slug: '发票规范', title: '发票规范', type: 'uses' }],
      tags: ['制度/财务', '常用'],
    };

    it('lists every page of entries', async () => {
      const fake = await serve(
        withSpaces([MANUAL], (request) => {
          if (request.pathname !== `/api/v1/spaces/${SPACE_ID}/wiki`) return undefined;
          return request.query.get('cursor') === null
            ? { body: { items: [summary(1), summary(2)], nextCursor: 'bmV4dA' } }
            : { body: { items: [summary(3)], nextCursor: null } };
        }),
      );
      const result = await run(sandbox, ['wiki', 'list']);
      assert.equal(result.code, 0);
      const lines = result.stdout.trimEnd().split('\n');
      assert.match(lines[0]!, /^SLUG\s+TYPE\s+TITLE\s+TAGS\s+REV\s+UPDATED\s+ID$/);
      assert.deepEqual(lines.slice(1).map((line) => line.split(/\s{2,}/)[0]), ['entry-1', 'entry-2', 'entry-3']);
      assert.deepEqual(
        fake.calls().filter((call) => call.pathname.endsWith('/wiki')).map((call) => call.query.get('cursor')),
        [null, 'bmV4dA'],
      );

      const asJson = await run(sandbox, ['wiki', 'list', '--json']);
      assert.deepEqual(JSON.parse(asJson.stdout), { items: [summary(1), summary(2), summary(3)], nextCursor: null });
    });

    it('fetches an entry by id or by slug and prints its metadata, sources and text', async () => {
      const fake = await serve(
        withSpaces([MANUAL], (request) => {
          if (request.pathname === `/api/v1/spaces/${SPACE_ID}/wiki/${detail.wikiId}`) return { body: detail };
          if (request.pathname === `/api/v1/spaces/${SPACE_ID}/wiki/by-slug` && request.query.get('slug') === '差旅 报销?') return { body: detail };
          return request.pathname.includes('/wiki/') ? failure('not_found', 'No such wiki entry in this space') : undefined;
        }),
      );
      const byId = await run(sandbox, ['wiki', 'get', detail.wikiId]);
      assert.equal(byId.code, 0);
      assert.match(byId.stdout, /^Title: {5}差旅报销\nSlug: {6}差旅报销\nId: {8}w_0000000000000007 {2}\(rev 7\)\nType: {6}entity \(workflow\)\n/);
      assert.match(
        byId.stdout,
        /Aliases: {3}出差报销, travel expenses\nTags: {6}制度\/财务, 常用\nEvidence: {2}in_use\nJudgment: {2}Applies to every trip since 2026-01\n/,
      );
      // A typed relation says which source it rests on; one from another entry says which way it points.
      assert.match(byId.stdout, /Relations:\n {2}depends_on {2}住宿标准 {2}住宿标准 {2}\(w_0000000000000009; says so: policy\/travel\.md@2\)\n/);
      assert.match(byId.stdout, /Related from:\n {2}发票规范 {2}uses {2}this entry {2}\(发票规范, w_0000000000000008\)\n/);
      assert.match(byId.stdout, /Author: {4}codex-a \(manual maintainers\)/);
      assert.match(byId.stdout, /Sources:\n {2}policy\/travel\.md@2 \(source updated, now rev 3\) {2}\(r_000000000000000a\)\n {2}policy\/invoice\.md@1 {2}\(r_000000000000000b\)\n/);
      assert.match(byId.stdout, /Links to:\n {2}发票规范 {2}发票规范 {2}\(mention, w_0000000000000008\)\n/);
      assert.doesNotMatch(byId.stdout, /Linked from:/);
      assert.ok(byId.stdout.endsWith(`\n\n${detail.body}`));

      const bySlug = await run(sandbox, ['wiki', 'get', '差旅 报销?', '--json']);
      assert.deepEqual(JSON.parse(bySlug.stdout), detail);
      assert.equal(fake.calls().at(-1)!.url, `/api/v1/spaces/${SPACE_ID}/wiki/by-slug?slug=${encodeURIComponent('差旅 报销?').replace(/%20/g, '+')}`);

      const missing = await run(sandbox, ['wiki', 'get', 'nonesuch']);
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /^error: No such wiki entry in this space \(not_found\)/);
    });
  });

  describe('query', () => {
    const response: QueryResponse = {
      query: '帮我查一下住宿标准',
      normalizedQuery: '住宿标准',
      wikis: [
        {
          kind: 'wiki',
          spaceId: SPACE_ID,
          wikiId: 'w_0000000000000007',
          rev: 3,
          slug: '差旅报销',
          type: 'strategy',
          title: '差旅报销',
          summary: '出差报销要交哪些材料、怎样提交',
          evidence: 'in_use',
          judgment: null,
          excerpt: { headingPath: ['差旅报销', '住宿标准'], text: '一线城市每晚上限 600 元。\n其他城市 400 元。' },
          sources: [
            { rawId: 'r_000000000000000a', path: 'policy/travel.md', citedRev: 2, currentRev: 3, updated: true },
            { rawId: 'r_000000000000000b', path: 'policy/invoice.md', citedRev: 1, currentRev: 1, updated: false },
          ],
          links: [],
          relations: [{ wikiId: 'w_0000000000000009', slug: '住宿标准', title: '住宿标准', type: 'depends_on' }],
          tags: ['制度/财务', '常用'],
        },
      ],
      raws: [
        {
          kind: 'raw',
          spaceId: OTHER_SPACE_ID,
          rawId: 'r_000000000000000a',
          rev: 3,
          path: 'policy/travel.md',
          title: '差旅报销规定',
          excerpt: { headingPath: [], text: '| 一线城市 | 600 元 |' },
          tags: [],
        },
      ],
    };

    it('searches one space and prints entries first, then source evidence', async () => {
      const fake = await serve(withSpaces([MANUAL], (request) => (request.pathname.endsWith('/query') ? { body: response } : undefined)));
      const result = await run(sandbox, ['query', '帮我查一下', '住宿标准', '--limit', '5']);
      assert.equal(result.code, 0);
      assert.equal(
        result.stdout,
        [
          'Results for "帮我查一下住宿标准", searched as "住宿标准" in space manual',
          '',
          'Wiki entries (1)',
          '',
          '1. 差旅报销  [strategy]',
          '   Slug: 差旅报销  Id: w_0000000000000007  Rev: 3',
          '   Summary: 出差报销要交哪些材料、怎样提交',
          '   Tags: 制度/财务, 常用',
          '   Relations: depends_on 住宿标准',
          '   Evidence: in_use',
          '   Sources: policy/travel.md@2 (source updated, now rev 3), policy/invoice.md@1',
          '   Excerpt (差旅报销 > 住宿标准):',
          '     一线城市每晚上限 600 元。',
          '     其他城市 400 元。',
          '',
          'Source evidence (1)',
          '',
          '1. policy/travel.md@3  差旅报销规定',
          '   Id: r_000000000000000a',
          '   Excerpt:',
          '     | 一线城市 | 600 元 |',
          '',
        ].join('\n'),
      );
      const call = fake.calls().at(-1)!;
      assert.deepEqual([call.method, call.pathname], ['POST', `/api/v1/spaces/${SPACE_ID}/query`]);
      assert.deepEqual(call.json, { query: '帮我查一下 住宿标准', limit: 5 });
    });

    it('searches every granted space with --space all', async () => {
      const fake = await serve(
        withSpaces([MANUAL, HANDBOOK], (request) =>
          request.pathname === '/api/v1/query' ? { body: { ...response, skippedSpaces: ['s_0000000000000009'] } } : undefined,
        ),
      );
      const result = await run(sandbox, ['query', '--space', 'all', '住宿标准']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /in all granted spaces\n/);
      assert.match(result.stdout, /1\. 差旅报销 {2}\[strategy\] {2}\[space manual\]\n/);
      assert.match(result.stdout, /1\. policy\/travel\.md@3 {2}差旅报销规定 {2}\[space handbook\]\n/);
      assert.match(result.stdout, /Not searched \(no read access\): s_0000000000000009\n$/);
      const call = fake.calls().find((entry) => entry.pathname === '/api/v1/query')!;
      assert.deepEqual(call.json, { query: '住宿标准', spaces: 'all' });

      const asJson = await run(sandbox, ['query', '--space', 'all', '--json', '住宿标准']);
      assert.deepEqual(JSON.parse(asJson.stdout), { ...response, skippedSpaces: ['s_0000000000000009'] });
    });

    it('says clearly when nothing was found, or when only sources match', async () => {
      const empty: QueryResponse = { query: 'quantum billing', normalizedQuery: 'quantum billing', wikis: [], raws: [] };
      await serve(withSpaces([MANUAL], (request) => (request.pathname.endsWith('/query') ? { body: request.json.query === 'only raws' ? { ...response, wikis: [] } : empty } : undefined)));
      const nothing = await run(sandbox, ['query', 'quantum', 'billing']);
      assert.equal(nothing.code, 0);
      assert.match(nothing.stdout, /^Nothing found for "quantum billing" in space manual\.\nNeither a wiki entry nor a source matches\./);

      const onlyRaws = await run(sandbox, ['query', 'only', 'raws']);
      assert.match(onlyRaws.stdout, /Wiki entries: none\. No compiled entry matches; only the sources below do\.\n\nSource evidence \(1\)/);
    });

    it('takes words that look like options after "--"', async () => {
      const fake = await serve(withSpaces([MANUAL], (request) => (request.pathname.endsWith('/query') ? { body: { ...response, wikis: [], raws: [] } } : undefined)));
      const result = await run(sandbox, ['query', '--', '--token', '--json']);
      assert.equal(result.code, 0);
      assert.deepEqual(fake.calls().at(-1)!.json, { query: '--token --json' });
      assert.match(result.stdout, /^Nothing found/);
    });
  });

  describe('status', () => {
    const overview: StatusResponse = {
      counts: { pendingRaws: 3, staleWikis: 1, hiddenWikis: 1 },
      pendingRaws: {
        items: [
          { rawId: 'r_000000000000000a', path: 'policy/travel.md', title: '差旅报销规定', rev: 2, processedRev: 1, entries: 3, updatedAt: '2026-01-02T00:00:00.000Z' },
          { rawId: 'r_000000000000000b', path: 'policy/invoice.md', title: '发票规范', rev: 1, processedRev: 0, entries: 0, updatedAt: '2026-01-01T00:00:00.000Z' },
        ],
        nextCursor: 'r_000000000000000b',
      },
      staleWikis: {
        items: [
          {
            wikiId: 'w_0000000000000007',
            slug: '差旅报销',
            title: '差旅报销',
            rev: 3,
            updatedSources: [{ rawId: 'r_000000000000000a', path: 'policy/travel.md', citedRev: 1, currentRev: 2 }],
          },
        ],
        nextCursor: null,
      },
      hiddenWikis: {
        items: [
          {
            wikiId: 'w_0000000000000008',
            slug: '备用金',
            type: 'manual',
            reason: 'source_archived',
            validSources: [{ rawId: 'r_000000000000000b', path: 'policy/invoice.md' }],
            withdrawnSources: [{ rawId: 'r_000000000000000c', status: 'archived' }],
          },
        ],
        nextCursor: null,
      },
    };

    it('shows what needs attention', async () => {
      await serve(withSpaces([MANUAL], (request) => (request.pathname.endsWith('/status') ? { body: overview } : undefined)));
      const result = await run(sandbox, ['status']);
      assert.equal(result.code, 0);
      assert.equal(
        result.stdout,
        [
          'Space manual (s_0000000000000001): 3 to compile, 1 with updated sources, 1 hidden',
          '',
          'Sources waiting to be compiled (2 of 3)',
          '  policy/travel.md@2  r_000000000000000a  compiled at rev 1, 3 entries so far  差旅报销规定',
          '  policy/invoice.md@1  r_000000000000000b  never compiled  发票规范',
          '  ... more: llmwiki status --kind pending_raws',
          '',
          'Entries whose sources changed (1)',
          '  差旅报销  w_0000000000000007  差旅报销',
          '    policy/travel.md: cites rev 1, now rev 2  (r_000000000000000a)',
          '',
          'Hidden entries (a source was withdrawn) (1)',
          '  备用金  w_0000000000000008  [manual]  source_archived',
          '    still valid: policy/invoice.md (r_000000000000000b)',
          '    withdrawn: r_000000000000000c (archived)',
          '',
        ].join('\n'),
      );
    });

    it('follows one list to its end with --kind', async () => {
      const third = { rawId: 'r_000000000000000c', path: 'z.md', title: 'Z', rev: 1, processedRev: 0, updatedAt: '2026-01-03T00:00:00.000Z' };
      const fake = await serve(
        withSpaces([MANUAL], (request) => {
          if (!request.pathname.endsWith('/status')) return undefined;
          assert.equal(request.query.get('kind'), 'pending_raws');
          return request.query.get('cursor') === null
            ? { body: { counts: overview.counts, pendingRaws: overview.pendingRaws } }
            : { body: { counts: overview.counts, pendingRaws: { items: [third], nextCursor: null } } };
        }),
      );
      const result = await run(sandbox, ['status', '--kind', 'pending_raws', '--json']);
      assert.equal(result.code, 0);
      assert.deepEqual(JSON.parse(result.stdout), {
        counts: overview.counts,
        pendingRaws: { items: [...overview.pendingRaws!.items, third], nextCursor: null },
      });
      assert.deepEqual(
        fake.calls().filter((call) => call.pathname.endsWith('/status')).map((call) => call.query.get('cursor')),
        [null, 'r_000000000000000b'],
      );

      const text = await run(sandbox, ['status', '--kind', 'pending_raws']);
      assert.match(text.stdout, /Sources waiting to be compiled \(3\)\n/);
      assert.doesNotMatch(text.stdout, /Entries whose sources changed/);
    });
  });
});
