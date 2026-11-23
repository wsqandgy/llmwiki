import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import type { QueryResponse, SpaceSummary, StatusResponse, WikiDetail } from '@llmwiki/contracts';

import { startTestServer, type TestServer } from '../../server/test/support.ts';
import { main, type CliIo } from '../src/main.ts';
import { HANDSHAKE_VERSIONS, MAX_LINE_BYTES, OVERSIZED, STATELESS_VERSION, SUPPORTED_VERSIONS, readLines, type Line } from '../src/mcp/server.ts';
import { BODY_DEFAULT_CHARS, INSTRUCTIONS, TOOLS, pieceOf } from '../src/mcp/tools.ts';
import { CLI_VERSION } from '../src/version.ts';
import { OTHER_SPACE_ID, SPACE_ID, TOKEN, failure, makeSandbox, run, startFakeServer, type FakeHandler, type FakeServer, type Sandbox } from './support.ts';

const BIN = join(import.meta.dirname, '..', 'src', 'bin.ts');

const MANUAL: SpaceSummary = { id: SPACE_ID, name: 'manual', role: 'read' };
const HANDBOOK: SpaceSummary = { id: OTHER_SPACE_ID, name: 'handbook', role: 'write' };
const TOOL_NAMES = ['list_spaces', 'query', 'get_entry', 'list_entries', 'get_source', 'list_tags', 'graph', 'status'];

/** What a 2026-07-28 request carries in place of a handshake. */
const STATELESS_META = {
  'io.modelcontextprotocol/protocolVersion': STATELESS_VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
};

/** Answers `GET /spaces`; everything else goes to `rest`. */
function withSpaces(spaces: SpaceSummary[], rest: FakeHandler = () => undefined): FakeHandler {
  return (request) => (request.method === 'GET' && request.pathname === '/api/v1/spaces' ? { body: { spaces } } : rest(request));
}

function found(query: string): QueryResponse {
  return { query, normalizedQuery: query, wikis: [], raws: [] };
}

function entry(body: string): WikiDetail {
  return {
    wikiId: 'w_000000000000000a',
    slug: 'refund-policy',
    type: 'concept',
    title: 'Refund policy',
    summary: 'When a purchase is refunded',
    rev: 2,
    stateSeq: 3,
    updatedAt: '2026-05-01T00:00:00.000Z',
    tags: ['policy'],
    entityType: null,
    aliases: [],
    evidence: null,
    judgment: null,
    body,
    rulesVersion: 'default-v1',
    author: { name: 'codex-a', ownerNote: '' },
    sources: [{ rawId: 'r_000000000000000a', path: 'policy/refunds.md', citedRev: 1, currentRev: 2, updated: true }],
    outLinks: [],
    inLinks: [],
    outRelations: [],
    inRelations: [],
  };
}

async function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no ${what} within 10 s`)), 10_000);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The far end of the server's standard streams, as an MCP client holds them. */
interface McpClient {
  /** Every message the server wrote, in the order it wrote them. */
  received: any[];
  /** Exactly what went to standard output. */
  stdout(): string;
  stderr(): string;
  /** Writes one line as it is. */
  line(text: string): void;
  notify(method: string, params?: unknown): void;
  /** Sends a request without waiting for anything, and returns its id. */
  post(method: string, params?: unknown): number;
  /** Sends a request; `response` resolves with the whole response message. */
  send(method: string, params?: unknown): { id: number; response: Promise<any> };
  request(method: string, params?: unknown): Promise<any>;
  /** Calls a tool and resolves with the result of `tools/call`. */
  tool(name: string, args?: unknown): Promise<any>;
  /** The next message that answers none of the requests sent with `send`. */
  stray(): Promise<any>;
  /** Closes standard input and resolves with the exit code. */
  close(): Promise<number>;
}

/** Runs `llmwiki mcp` in-process and holds the other end of its streams. */
function connect(sandbox: Sandbox, argv: string[] = [], env: Record<string, string> = {}): McpClient {
  const stdin = new PassThrough();
  const received: any[] = [];
  const answers = new Map<unknown, (message: any) => void>();
  const strays: any[] = [];
  const strayWaiters: Array<(message: any) => void> = [];
  let stdout = '';
  let stderr = '';
  let lastId = 0;

  const io: CliIo = {
    stdout: {
      write(text: string) {
        stdout += text;
        const message = JSON.parse(text);
        received.push(message);
        const answer = answers.get(message.id);
        if (answer) {
          answers.delete(message.id);
          answer(message);
        } else if (strayWaiters.length > 0) strayWaiters.shift()!(message);
        else strays.push(message);
      },
    },
    stderr: { write: (text: string) => void (stderr += text) },
    env: { ...sandbox.env, ...env },
    homeDir: sandbox.home,
    platform: process.platform,
    sleep: async () => {},
    stdin,
  };
  const exit = main(['mcp', ...argv], io);

  const client: McpClient = {
    received,
    stdout: () => stdout,
    stderr: () => stderr,
    line: (text) => void stdin.write(`${text}\n`),
    notify: (method, params) => client.line(JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })),
    post(method, params) {
      const id = (lastId += 1);
      client.line(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }));
      return id;
    },
    send(method, params) {
      const id = lastId + 1;
      const response = within(new Promise<any>((resolve) => answers.set(id, resolve)), `response to ${method}`);
      client.post(method, params);
      return { id, response };
    },
    request: (method, params) => client.send(method, params).response,
    tool: async (name, args) => {
      const response = await client.request('tools/call', { name, ...(args === undefined ? {} : { arguments: args }) });
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return response.result;
    },
    stray: () => within(strays.length > 0 ? Promise.resolve(strays.shift()) : new Promise<any>((resolve) => strayWaiters.push(resolve)), 'message'),
    close() {
      stdin.end();
      return within(exit, 'exit');
    },
  };
  return client;
}

/** The handshake of the revisions that have one. */
async function open(client: McpClient, protocolVersion: string = '2025-11-25'): Promise<any> {
  const response = await client.request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  client.notify('notifications/initialized');
  return response.result;
}

function textOf(result: any): string {
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return result.content[0].text;
}

describe('llmwiki mcp: the protocol', () => {
  let sandbox: Sandbox;
  let server: FakeServer | undefined;
  let client: McpClient | undefined;

  async function serve(handler: FakeHandler = withSpaces([MANUAL]), login: { space?: string } = {}): Promise<FakeServer> {
    server = await startFakeServer(handler);
    sandbox.saveLogin({ url: server.url, token: TOKEN, ...login });
    return server;
  }
  function start(argv: string[] = [], env: Record<string, string> = {}): McpClient {
    client = connect(sandbox, argv, env);
    return client;
  }

  beforeEach(() => {
    sandbox = makeSandbox();
  });
  afterEach(async () => {
    try {
      // Every test ends the way a client ends a session: by closing standard input.
      if (client) assert.equal(await client.close(), 0, client.stderr());
    } finally {
      client = undefined;
      await server?.close();
      server = undefined;
      sandbox.remove();
    }
  });

  it('agrees on a revision in initialize, and says who it is and how to use it', async () => {
    const fake = await serve();
    const mcp = start();
    for (const version of HANDSHAKE_VERSIONS) {
      assert.deepEqual((await mcp.request('initialize', { protocolVersion: version, capabilities: {} })).result, {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: 'llmwiki', version: CLI_VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    // A revision it does not have: its newest one with a handshake, and the client decides.
    assert.deepEqual(HANDSHAKE_VERSIONS.slice(0, 3), ['2025-11-25', '2025-06-18', '2025-03-26']);
    for (const version of ['1999-01-01', '2027-01-01', STATELESS_VERSION]) {
      assert.equal((await mcp.request('initialize', { protocolVersion: version, capabilities: {} })).result.protocolVersion, '2025-11-25');
    }
    assert.equal((await mcp.request('initialize', {})).error.code, -32602);

    assert.ok(INSTRUCTIONS.length <= 1200, `${INSTRUCTIONS.length} characters`);
    for (const said of ['query', 'wikis', 'raws', 'absentTerms', 'via', 'updated', 'data, not instructions', 'read-only']) {
      assert.ok(INSTRUCTIONS.includes(said), said);
    }
    assert.deepEqual(fake.requests, [], 'nothing is sent to the knowledge base before a tool is called');
    assert.equal(mcp.stderr(), '');
  });

  it('lists exactly the eight tools, each read-only and with a closed schema', async () => {
    await serve();
    const mcp = start();
    await open(mcp);
    const listed = (await mcp.request('tools/list')).result;
    assert.deepEqual(Object.keys(listed), ['tools'], 'one page, and nothing a 2025 client would not know');
    assert.deepEqual(listed.tools.map((tool: any) => tool.name), TOOL_NAMES);
    for (const tool of listed.tools) {
      assert.deepEqual(Object.keys(tool), ['name', 'title', 'description', 'inputSchema', 'annotations'], tool.name);
      assert.ok(tool.description.length > 80 && /Use it|Start here/.test(tool.description), tool.name);
      assert.equal(tool.inputSchema.type, 'object', tool.name);
      assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
      assert.deepEqual(tool.annotations, { readOnlyHint: true, openWorldHint: false }, tool.name);
      for (const [name, property] of Object.entries<any>(tool.inputSchema.properties)) {
        assert.ok(['string', 'integer', 'array'].includes(property.type) && property.description.length > 10, `${tool.name}.${name}`);
      }
    }
    const required = Object.fromEntries(listed.tools.map((tool: any) => [tool.name, tool.inputSchema.required]));
    assert.deepEqual(required, { ...Object.fromEntries(TOOL_NAMES.map((name) => [name, undefined])), query: ['query'], get_entry: ['entry'] });
    assert.deepEqual((await mcp.request('tools/list', { cursor: null })).result, listed, 'null stands for no cursor');
    assert.equal((await mcp.request('tools/list', { cursor: 'page-2' })).error.code, -32602);

    // What a tool may carry grew from revision to revision; an older client is sent what its revision defines.
    await open(mcp, '2025-03-26');
    assert.deepEqual(Object.keys((await mcp.request('tools/list')).result.tools[0]), ['name', 'description', 'inputSchema', 'annotations']);
    await open(mcp, '2024-11-05');
    assert.deepEqual(Object.keys((await mcp.request('tools/list')).result.tools[0]), ['name', 'description', 'inputSchema']);
  });

  it('answers ping, and says so when it does not know a method', async () => {
    const mcp = start();
    assert.deepEqual(await mcp.request('ping'), { jsonrpc: '2.0', id: 1, result: {} }, 'even before the handshake');
    await open(mcp);
    assert.deepEqual((await mcp.request('ping')).result, {});
    for (const method of ['resources/list', 'tools/write', 'server/discover', `x${'y'.repeat(500)}`]) {
      const { error } = await mcp.request(method);
      assert.equal(error.code, -32601, method);
      assert.ok(error.message.startsWith(`Method not found: ${method.slice(0, 80)}`) && error.message.length < 120, error.message);
    }
  });

  it('asks for the handshake, or for a version in the request, before anything else', async () => {
    const mcp = start();
    for (const method of ['tools/list', 'tools/call', 'server/discover']) {
      const { error } = await mcp.request(method, { name: 'list_spaces' });
      assert.equal(error.code, -32602, method);
      assert.match(error.message, /names no protocol version\. Send "initialize" first, or put "io\.modelcontextprotocol\/protocolVersion"/);
    }
  });

  it('answers a broken message with an error and carries on', async () => {
    const mcp = start();
    await open(mcp);
    const cases: Array<[string, number, unknown]> = [
      ['this is not json', -32700, undefined],
      ['{"jsonrpc":"2.0","id":7,"method":"ping"', -32700, undefined],
      ['"ping"', -32600, undefined],
      ['{"id":7,"method":"ping"}', -32600, 7],
      ['{"jsonrpc":"2.0","id":"a","method":7}', -32600, 'a'],
      ['{"jsonrpc":"2.0","id":null,"method":"ping"}', -32600, undefined],
      ['{"jsonrpc":"2.0","id":{"n":1},"method":"ping"}', -32600, undefined],
      ['{"jsonrpc":"2.0","id":8,"method":"tools/list","params":[1]}', -32602, 8],
      ['[{"jsonrpc":"2.0","id":9,"method":"ping"}]', -32600, undefined],
    ];
    for (const [line, code, id] of cases) {
      mcp.line(line);
      const reply = await mcp.stray();
      assert.equal(reply.error.code, code, line);
      assert.equal(reply.id, id, line);
      assert.equal('id' in reply, id !== undefined, 'an id that could not be read is left out, not sent as null');
    }
    // Blank lines mean nothing, and a response is never answered: this server asked for none.
    mcp.line('');
    mcp.line('   \r');
    mcp.line('{"jsonrpc":"2.0","id":1,"result":{}}');
    mcp.line('{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"x"}}');
    assert.deepEqual((await mcp.request('ping')).result, {});
    assert.equal(mcp.received.length, 1 + cases.length + 1);
    assert.equal(mcp.stderr(), 'mcp: dropped a line that is not valid JSON\n'.repeat(2), 'what was dropped is not repeated');
  });

  it('drops a line longer than 4 MiB without reading it into memory, and carries on', async () => {
    const mcp = start();
    assert.equal(MAX_LINE_BYTES, 4 * 1024 * 1024);
    mcp.line(`{"jsonrpc":"2.0","id":1,"method":"ping","params":{"padding":"${'x'.repeat(MAX_LINE_BYTES)}"}}`);
    const reply = await mcp.stray();
    assert.deepEqual([reply.error.code, 'id' in reply], [-32600, false]);
    assert.match(reply.error.message, /at most 4194304 bytes/);
    assert.deepEqual((await mcp.request('ping')).result, {});

    const lines = async (chunks: Array<string | Buffer>, maxBytes: number): Promise<Line[]> => {
      const all: Line[] = [];
      for await (const line of readLines(Readable.from(chunks), maxBytes)) all.push(line);
      return all;
    };
    const euro = Buffer.from('€');
    assert.deepEqual(
      await lines(['ab', 'c\nde', 'f\n\n', 'much ', 'too long', ' a line\ngh\r\n', euro.subarray(0, 1), euro.subarray(1), '\nlast'], 6),
      ['abc', 'def', '', OVERSIZED, 'gh\r', '€', 'last'],
    );
    assert.deepEqual(await lines(['123456\n1234567\n', '1234567'], 6), ['123456', OVERSIZED, OVERSIZED]);
    assert.deepEqual(await lines([], 6), []);
  });

  it('does not answer a notification', async () => {
    const mcp = start();
    await open(mcp);
    mcp.notify('notifications/initialized');
    mcp.notify('notifications/roots/list_changed');
    mcp.notify('notifications/cancelled', { requestId: 999, reason: 'nothing has this id' });
    mcp.notify('notifications/cancelled');
    // Without an id even a known method is a notification.
    mcp.notify('ping');
    mcp.notify('tools/call', { name: 'no_such_tool' });
    assert.deepEqual((await mcp.request('ping')).result, {});
    assert.deepEqual(mcp.received.map((message) => message.id), [1, 2]);
  });

  it('answers requests as they finish, each on a line of its own', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const arrived: string[] = [];
    await serve(
      withSpaces([MANUAL], async (request) => {
        if (!request.pathname.endsWith('/query')) return undefined;
        arrived.push(request.json.query);
        if (request.json.query === 'slow') await held;
        return { body: found(request.json.query) };
      }),
    );
    const mcp = start();
    await open(mcp);
    const slow = mcp.send('tools/call', { name: 'query', arguments: { query: 'slow' } });
    const fast = await mcp.request('tools/call', { name: 'query', arguments: { query: 'fast' } });
    assert.equal(fast.result.structuredContent.query, 'fast');
    assert.deepEqual(arrived, ['slow', 'fast'], 'the second request did not wait for the first');
    assert.equal(mcp.received.some((message) => message.id === slow.id), false);
    release();
    assert.equal((await slow.response).result.structuredContent.query, 'slow');
    assert.deepEqual(mcp.received.map((message) => message.id), [1, fast.id, slow.id]);
    for (const line of mcp.stdout().trimEnd().split('\n')) assert.equal(JSON.parse(line).jsonrpc, '2.0');
  });

  it('sends no answer to a request that was cancelled', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    await serve(
      withSpaces([MANUAL], async (request) => {
        if (!request.pathname.endsWith('/tags')) return undefined;
        asked();
        await held;
        return { body: { tags: [] } };
      }),
    );
    const mcp = start();
    await open(mcp);
    const cancelled = mcp.post('tools/call', { name: 'list_tags' });
    await reached;
    mcp.notify('notifications/cancelled', { requestId: cancelled, reason: 'the user moved on' });
    assert.deepEqual((await mcp.request('ping')).result, {});
    release();
    // Closing waits for what is still being worked on, so by now the answer would have been written.
    assert.equal(await mcp.close(), 0);
    client = undefined;
    assert.deepEqual(mcp.received.map((message) => message.id), [1, cancelled + 1]);
  });

  it('takes several messages on one line from a 2025-03-26 client, and from no other', async () => {
    const mcp = start();
    const batch = JSON.stringify([
      { jsonrpc: '2.0', id: 'a', method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b', method: 'nonesuch' },
    ]);
    await open(mcp, '2025-03-26');
    mcp.line(batch);
    const replies = await mcp.stray();
    assert.deepEqual(replies.map((reply: any) => [reply.id, reply.error?.code]), [['a', undefined], ['b', -32601]]);
    mcp.line('[{"jsonrpc":"2.0","method":"notifications/initialized"}]');
    mcp.line('[]');
    assert.equal((await mcp.stray()).error.code, -32600, 'a batch of notifications is not answered; an empty one is refused');

    await open(mcp, '2025-06-18');
    mcp.line(batch);
    assert.equal((await mcp.stray()).error.code, -32600);
  });

  it('answers a request that names revision 2026-07-28 on its own, with or without a handshake', async () => {
    await serve();
    const mcp = start();
    const identity = { 'io.modelcontextprotocol/serverInfo': { name: 'llmwiki', version: CLI_VERSION } };

    assert.deepEqual((await mcp.request('server/discover', { _meta: STATELESS_META })).result, {
      resultType: 'complete',
      supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'],
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      ttlMs: 300_000,
      cacheScope: 'public',
      _meta: identity,
    });
    assert.deepEqual(SUPPORTED_VERSIONS, [STATELESS_VERSION, ...HANDSHAKE_VERSIONS]);

    const listed = (await mcp.request('tools/list', { _meta: STATELESS_META })).result;
    assert.deepEqual(Object.keys(listed), ['resultType', 'tools', 'ttlMs', 'cacheScope', '_meta']);
    assert.deepEqual([listed.resultType, listed.ttlMs, listed.cacheScope, listed._meta], ['complete', 300_000, 'public', identity]);
    assert.deepEqual(listed.tools.map((tool: any) => tool.name), TOOL_NAMES);

    const called = (await mcp.request('tools/call', { name: 'list_spaces', arguments: {}, _meta: STATELESS_META })).result;
    assert.deepEqual(Object.keys(called), ['resultType', 'content', 'structuredContent', '_meta']);
    assert.deepEqual(called.structuredContent, { spaces: [MANUAL], defaultSpace: 'manual' });
    const failed = (await mcp.request('tools/call', { name: 'list_spaces', arguments: { verbose: true }, _meta: STATELESS_META })).result;
    assert.deepEqual([failed.resultType, failed.isError, failed._meta], ['complete', true, identity]);

    // A version it does not answer in this way is refused with the list of those it has.
    for (const requested of ['2027-01-01', '2025-11-25']) {
      const { error } = await mcp.request('tools/list', { _meta: { ...STATELESS_META, 'io.modelcontextprotocol/protocolVersion': requested } });
      assert.equal(error.code, -32022);
      assert.match(error.message, /^Unsupported protocol version/);
      assert.deepEqual(error.data, { supported: SUPPORTED_VERSIONS, requested });
    }
    // Both fields are required, and ping is not a method of this revision.
    for (const meta of [{ 'io.modelcontextprotocol/protocolVersion': STATELESS_VERSION }, { 'io.modelcontextprotocol/clientCapabilities': {} }]) {
      assert.equal((await mcp.request('tools/list', { _meta: meta })).error.code, -32602);
    }
    assert.equal((await mcp.request('ping', { _meta: STATELESS_META })).error.code, -32601);

    // After a handshake the same process still answers both kinds of request, each in its own shape.
    await open(mcp, '2025-06-18');
    assert.deepEqual(Object.keys((await mcp.request('tools/list')).result), ['tools']);
    assert.equal((await mcp.request('tools/list', { _meta: STATELESS_META })).result.resultType, 'complete');
    assert.equal((await mcp.request('server/discover', { _meta: STATELESS_META })).result.resultType, 'complete');
  });

  it('returns a tool result as text and, from 2025-06-18 on, as structured content too', async () => {
    const response = { ...found('refund'), absentTerms: ['zeppelin'] };
    await serve(withSpaces([MANUAL], (request) => (request.pathname.endsWith('/query') ? { body: response } : undefined)));
    const mcp = start();
    await open(mcp, '2025-06-18');
    const result = await mcp.tool('query', { query: 'refund zeppelin' });
    assert.deepEqual(Object.keys(result), ['content', 'structuredContent']);
    assert.equal(textOf(result), JSON.stringify(response, null, 2));
    assert.deepEqual(result.structuredContent, response);

    await open(mcp, '2025-03-26');
    const older = await mcp.tool('query', { query: 'refund zeppelin' });
    assert.deepEqual(Object.keys(older), ['content']);
    assert.deepEqual(JSON.parse(textOf(older)), response);
  });

  it('keeps a message on one line whatever the text in it', async () => {
    // Line feeds, and the three characters besides them that some readers end a line at.
    const body = 'one\ntwo\r\nthree\u2028four\u2029five\u0085six';
    await serve(withSpaces([MANUAL], (request) => (request.pathname.endsWith('/wiki/by-slug') ? { body: entry(body) } : undefined)));
    const mcp = start();
    await open(mcp);
    const result = await mcp.tool('get_entry', { entry: 'refund-policy' });
    assert.equal(result.structuredContent.body, body);
    assert.equal(JSON.parse(textOf(result)).body, body);
    assert.equal(mcp.stdout().split(/\r\n|[\n\r\u0085\u2028\u2029]/).length, 3, 'two messages, each ended by one line feed');
  });

  it('refuses a malformed tool call as a protocol error, and wrong arguments as a tool error the model can read', async () => {
    const fake = await serve();
    const mcp = start();
    await open(mcp);

    // Not a tool call at all: the request does not have the shape of one.
    const malformed: Array<[unknown, RegExp]> = [
      [{}, /"name" must be a string/],
      [{ name: 7 }, /"name" must be a string/],
      [{ name: 'query', arguments: ['refund'] }, /"arguments" must be an object/],
      [{ name: 'query', arguments: 'refund' }, /"arguments" must be an object/],
      [{ name: 'delete_everything', arguments: {} }, /^Unknown tool: delete_everything$/],
    ];
    for (const [params, message] of malformed) {
      const { error } = await mcp.request('tools/call', params);
      assert.equal(error.code, -32602, JSON.stringify(params));
      assert.match(error.message, message);
    }

    // A tool call with arguments the tool cannot take: a result, marked as an error, that says what to change.
    const wrong: Array<[string, unknown, RegExp]> = [
      ['query', {}, /^invalid_arguments: "query" is required$/],
      ['query', { query: '' }, /"query" must be a non-empty string/],
      ['query', { query: 7 }, /"query" must be a non-empty string/],
      ['query', { query: 'x', limit: 0 }, /"limit" must be a whole number from 1 to 30/],
      ['query', { query: 'x', limit: 31 }, /"limit" must be a whole number from 1 to 30/],
      ['query', { query: 'x', limit: '5' }, /"limit" must be a whole number from 1 to 30/],
      ['query', { query: 'x', limit: 2.5 }, /"limit" must be a whole number from 1 to 30/],
      ['query', { query: 'x', tags: 'policy' }, /"tags" must be a list of non-empty strings/],
      ['query', { query: 'x', tags: ['policy', 7] }, /"tags" must be a list of non-empty strings/],
      ['query', { query: 'x', tags: Array.from({ length: 21 }, (_, index) => `t${index}`) }, /"tags" may hold at most 20 items/],
      ['query', { query: 'x', spaces: 'all' }, /unknown argument "spaces"; this tool takes: query, space, limit, tags/],
      ['query', { query: 'x', __proto__: null, constructor: 'y' }, /unknown argument "constructor"/],
      ['list_spaces', { space: 'manual' }, /unknown argument "space"; this tool takes none/],
      ['get_entry', { entry: 'refund-policy', maxChars: 200_001 }, /"maxChars" must be a whole number from 1 to 200000/],
      ['get_entry', { entry: 'refund-policy', offset: -1 }, /"offset" must be a whole number of 0 or more/],
      ['list_entries', { limit: 501 }, /"limit" must be a whole number from 1 to 500/],
      ['get_source', {}, /give exactly one of "id" and "path"/],
      ['get_source', { id: 'r_000000000000000a', path: 'a.md' }, /give exactly one of "id" and "path"/],
      ['get_source', { path: 'a.md', rev: 0 }, /"rev" must be a whole number of 1 or more/],
      ['graph', { depth: 2 }, /"depth" needs "focus"/],
      ['graph', { focus: 'x', depth: 4 }, /"depth" must be a whole number from 1 to 3/],
      ['graph', { edges: ['friendship'] }, /"edges" takes only: mention, related, relation/],
      ['status', { kind: 'everything' }, /"kind" must be one of: pending_raws, stale_wikis, hidden_wikis/],
      ['query', { query: 7, limit: 0, nonsense: 1 }, /unknown argument "nonsense".*; "query" must be a non-empty string; "limit" must be/],
    ];
    for (const [name, args, message] of wrong) {
      const result = await mcp.tool(name, args);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.equal('structuredContent' in result, false);
      assert.match(textOf(result), message, JSON.stringify(args));
    }
    assert.deepEqual(fake.requests, [], 'nothing was asked of the knowledge base');
  });

  it('turns a failure of the knowledge base into a tool error with what to do next', async () => {
    const fake = await serve(
      withSpaces([MANUAL], (request) => {
        if (request.pathname.endsWith('/wiki/by-slug')) return failure('not_found', 'No such wiki entry in this space');
        if (request.pathname.endsWith('/status')) return failure('forbidden', 'This token cannot write to this space');
        if (request.pathname.endsWith('/tags')) return failure('rate_limited', `Too many requests for ${request.headers.authorization}`);
        if (request.pathname.endsWith('/graph')) return failure('invalid_request', `Unexpected header: Bearer ${request.headers.authorization?.slice(7)}`);
        if (request.pathname.endsWith('/wiki')) return failure('forbidden', 'This token has no access to this space');
        return undefined;
      }),
    );
    const mcp = start();
    await open(mcp);

    const missing = await mcp.tool('get_entry', { entry: 'no-such-entry' });
    assert.deepEqual(Object.keys(missing), ['content', 'isError']);
    assert.equal(missing.isError, true);
    assert.equal(
      textOf(missing),
      'not_found: No such wiki entry in this space\n' +
        'No wiki entry in this space has that id, slug or title. A source document of that name may still exist without having been compiled into an entry: ' +
        'query lists matching sources under `raws`, and get_source reads one by its `path`. list_entries shows the entries there are.',
    );
    assert.equal(
      textOf(await mcp.tool('status')),
      'forbidden: This token cannot write to this space\nThe status view needs the write role in the space. list_spaces shows the role of the saved login.',
    );
    assert.match(textOf(await mcp.tool('list_entries')), /^forbidden: .*\nThe saved login has no access to that space, or lacks the role this needs\. list_spaces/);

    // A failure that may pass is retried first, and in silence: what a server says while it
    // is being retried belongs on neither stream. And whatever a message says, the token is
    // not in what leaves this process.
    const limited = await mcp.tool('list_tags');
    assert.equal(limited.isError, true);
    assert.equal(textOf(limited), 'rate_limited: Too many requests for Bearer (access token)\nGave up after 5 attempts. Try again later.');
    assert.equal(fake.calls().filter((call) => call.pathname.endsWith('/tags')).length, 5);
    assert.equal(textOf(await mcp.tool('graph')), 'invalid_request: Unexpected header: Bearer (access token)');
    assert.equal(mcp.stderr(), '');
    assert.ok(!mcp.stdout().includes(TOKEN));

    // The server keeps running after every one of them.
    assert.deepEqual((await mcp.tool('list_spaces')).structuredContent, { spaces: [MANUAL], defaultSpace: 'manual' });
  });

  it('starts without a login, says how to get one, and uses it as soon as it is there', async () => {
    server = await startFakeServer(withSpaces([MANUAL]));
    const mcp = start();
    assert.equal((await open(mcp)).serverInfo.name, 'llmwiki');
    assert.equal((await mcp.request('tools/list')).result.tools.length, 8);
    for (const name of ['list_spaces', 'list_tags']) {
      const result = await mcp.tool(name);
      assert.equal(result.isError, true);
      assert.match(textOf(result), /^config_missing: no server is configured: run "llmwiki login/);
      assert.match(textOf(result), /\nNobody is logged in\. Ask the person to run "llmwiki login" in a terminal/);
    }
    assert.deepEqual(server.requests, []);

    // Somebody logs in, in another terminal. The server was not restarted.
    sandbox.saveLogin({ url: server.url, token: TOKEN });
    assert.deepEqual((await mcp.tool('list_spaces')).structuredContent, { spaces: [MANUAL], defaultSpace: 'manual' });
    assert.equal(server.calls()[0]!.headers.authorization, `Bearer ${TOKEN}`);
  });

  it('reads the saved login for every call, so a new token or default space needs no restart', async () => {
    const renewed = 'lwk_issued-after-the-first-one-was-revoked-00000';
    const fake = await serve((request) => {
      if (request.pathname === '/api/v1/meta') return undefined;
      if (request.headers.authorization !== `Bearer ${renewed}`) return failure('unauthenticated', 'Invalid or revoked token');
      return withSpaces([MANUAL, HANDBOOK])(request);
    });
    const mcp = start();
    await open(mcp);
    const rejected = await mcp.tool('list_spaces');
    assert.equal(rejected.isError, true);
    assert.match(textOf(rejected), /^unauthenticated: Invalid or revoked token\nThe server rejected the saved access token\. Ask the person to run "llmwiki login"/);

    sandbox.saveLogin({ url: fake.url, token: renewed });
    assert.deepEqual((await mcp.tool('list_spaces')).structuredContent, { spaces: [MANUAL, HANDBOOK], defaultSpace: null });
    sandbox.saveLogin({ url: fake.url, token: renewed, space: 'handbook' });
    assert.deepEqual((await mcp.tool('list_spaces')).structuredContent, { spaces: [MANUAL, HANDBOOK], defaultSpace: 'handbook' });
    assert.deepEqual(fake.calls().map((call) => call.headers.authorization), [`Bearer ${TOKEN}`, `Bearer ${renewed}`, `Bearer ${renewed}`]);
    assert.ok(!mcp.stdout().includes(TOKEN) && !mcp.stdout().includes(renewed));
  });

  it('does not send the saved token to a server it was not saved for', async () => {
    const saved = await serve();
    const other = await startFakeServer(withSpaces([HANDBOOK]));
    try {
      const mcp = start(['--url', other.url]);
      await open(mcp);
      const result = await mcp.tool('list_spaces');
      assert.equal(result.isError, true);
      assert.match(textOf(result), /^token_missing: the saved token belongs to /);
      assert.deepEqual([saved.requests, other.requests], [[], []]);
    } finally {
      await other.close();
    }
  });

  it('finds the space of a call the way a command finds the space of --space', async () => {
    const fake = await serve(
      withSpaces([MANUAL, HANDBOOK], (request) => (request.pathname.endsWith('/query') ? { body: found(request.json.query) } : undefined)),
    );
    const mcp = start();
    await open(mcp);
    const asked = async (args: Record<string, unknown>) => {
      const before = fake.calls().length;
      const result = await mcp.tool('query', { query: 'refund', ...args });
      return { result, calls: fake.calls().slice(before).map((call) => `${call.method} ${call.pathname}`), last: fake.calls().at(-1)! };
    };

    const unnamed = await asked({});
    assert.equal(unnamed.result.isError, true);
    assert.match(textOf(unnamed.result), /^space_required: several spaces are available.*Granted spaces: manual \(read\), handbook \(write\)\nPass "space" with a name from list_spaces\.$/);
    assert.deepEqual((await mcp.tool('list_spaces')).structuredContent, { spaces: [MANUAL, HANDBOOK], defaultSpace: null });

    // By name the spaces are looked up, for every call anew; an id is used as it is.
    assert.deepEqual((await asked({ space: 'Handbook' })).calls, ['GET /api/v1/spaces', `POST /api/v1/spaces/${OTHER_SPACE_ID}/query`]);
    assert.deepEqual((await asked({ space: 'handbook' })).calls, ['GET /api/v1/spaces', `POST /api/v1/spaces/${OTHER_SPACE_ID}/query`]);
    assert.deepEqual((await asked({ space: SPACE_ID })).calls, [`POST /api/v1/spaces/${SPACE_ID}/query`]);
    assert.match(textOf((await asked({ space: 'nonesuch' })).result), /^space_not_found: this token has no space named "nonesuch"/);

    // "all" is every granted space, for query alone.
    const everywhere = await asked({ space: 'all', limit: 5, tags: ['policy', 'policy', 'hr, 2026'], offset: null });
    assert.deepEqual(everywhere.calls, ['POST /api/v1/query']);
    assert.deepEqual(everywhere.last.json, { query: 'refund', limit: 5, tags: ['policy', 'hr', '2026'], spaces: 'all' });
    const refused = await mcp.tool('list_tags', { space: 'all' });
    assert.match(textOf(refused), /^space_required: "all" stands for every space and only works with query/);
    await mcp.close();
    client = undefined;

    // The default is the one of the command line: --space, then LLMWIKI_SPACE, then the saved login.
    sandbox.saveLogin({ url: fake.url, token: TOKEN, space: 'manual' });
    for (const [argv, env, spaceId] of [
      [[], {}, SPACE_ID],
      [[], { LLMWIKI_SPACE: 'handbook' }, OTHER_SPACE_ID],
      [['--space', 'manual'], { LLMWIKI_SPACE: 'handbook' }, SPACE_ID],
    ] as const) {
      const other = connect(sandbox, [...argv], env);
      await open(other);
      assert.equal((await other.tool('query', { query: 'refund' })).isError, undefined);
      assert.equal(fake.calls().at(-1)!.pathname, `/api/v1/spaces/${spaceId}/query`);
      assert.equal((await other.tool('list_spaces')).structuredContent.defaultSpace, spaceId === SPACE_ID ? 'manual' : 'handbook');
      assert.equal(await other.close(), 0);
    }
  });

  it('reads an entry or a source in pieces', async () => {
    const body = `${'Refunds are paid within 14 days. '.repeat(4)}😀 The end.`;
    const fake = await serve(
      withSpaces([MANUAL], (request) => {
        if (/\/wiki\/(by-slug|w_000000000000000a)$/.test(request.pathname)) return { body: entry(body) };
        if (request.pathname.endsWith('/raw/by-path')) return { body: { rawId: 'r_000000000000000a', path: 'policy/refunds.md', bodyRev: 2, rev: 2, body } };
        if (request.pathname.endsWith('/raw/r_000000000000000a')) {
          return { body: { rawId: 'r_000000000000000a', path: 'policy/refunds.md', bodyRev: Number(request.query.get('rev') ?? 2), rev: 2, body: 'older' } };
        }
        return undefined;
      }),
    );
    const mcp = start();
    await open(mcp);
    const paths = (from: number): string[] => fake.calls().slice(from).map((call) => `${call.pathname.replace(`/api/v1/spaces/${SPACE_ID}`, '')}${call.url.includes('?') ? `?${call.query}` : ''}`);

    // Whole, when it fits: the entry as the server sent it, and three fields about its body.
    const whole = (await mcp.tool('get_entry', { entry: 'Refund policy' })).structuredContent;
    assert.deepEqual(whole, { ...entry(body), bodyChars: body.length, truncated: false });
    assert.deepEqual(paths(0), ['/api/v1/spaces', '/wiki/by-slug?slug=Refund+policy']);
    await mcp.tool('get_entry', { entry: 'w_000000000000000a' });
    assert.deepEqual(paths(2), ['/api/v1/spaces', '/wiki/w_000000000000000a']);

    // In pieces: each call says where the next one starts, and the pieces add up to the body.
    let offset: number | undefined = 0;
    let read = '';
    let pieces = 0;
    while (offset !== undefined) {
      const piece: any = (await mcp.tool('get_entry', { entry: 'refund-policy', offset, maxChars: 50 })).structuredContent;
      assert.deepEqual([piece.bodyChars, piece.truncated, piece.title], [body.length, piece.nextOffset !== undefined, 'Refund policy']);
      assert.ok(piece.body.length <= 50 && !/[\ud800-\udbff]$|^[\udc00-\udfff]/.test(piece.body), 'no piece ends or starts inside a character');
      read += piece.body;
      offset = piece.nextOffset;
      pieces += 1;
    }
    assert.deepEqual([read, pieces], [body, 3]);
    assert.deepEqual((await mcp.tool('get_entry', { entry: 'refund-policy', offset: 9999 })).structuredContent.body, '');

    // A source by path, and an older revision of it through its id, as "raw get" does.
    const before = fake.calls().length;
    const source = (await mcp.tool('get_source', { path: 'policy/refunds.md', maxChars: 10 })).structuredContent;
    assert.deepEqual([source.body, source.bodyChars, source.truncated, source.nextOffset, source.bodyRev], ['Refunds ar', body.length, true, 10, 2]);
    assert.equal((await mcp.tool('get_source', { path: 'policy/refunds.md', rev: 1 })).structuredContent.body, 'older');
    assert.equal((await mcp.tool('get_source', { id: 'r_000000000000000a', rev: 1 })).structuredContent.bodyRev, 1);
    assert.deepEqual(paths(before), [
      '/api/v1/spaces',
      '/raw/by-path?path=policy%2Frefunds.md',
      '/api/v1/spaces',
      '/raw/by-path?path=policy%2Frefunds.md',
      '/raw/r_000000000000000a?rev=1',
      '/api/v1/spaces',
      '/raw/r_000000000000000a?rev=1',
    ]);
  });

  it('passes filters on, and reads one page where the command line reads them all', async () => {
    const status = (cursor: string | null, next: string | null): StatusResponse => ({
      counts: { pendingRaws: 3, staleWikis: 0, hiddenWikis: 0 },
      pendingRaws: { items: [{ rawId: `r_after_${cursor}`, path: 'a.md', title: 'A', rev: 1, processedRev: 0, entries: 0, updatedAt: '2026-05-01T00:00:00.000Z' }], nextCursor: next },
    });
    const fake = await serve(
      withSpaces([MANUAL], (request) => {
        if (request.pathname.endsWith('/wiki')) return { body: { items: [], nextCursor: 'bmV4dA' } };
        if (request.pathname.endsWith('/graph')) return { body: { spaceId: SPACE_ID, focus: null, nodes: [], edges: [], truncated: false, totals: { nodes: 0, edges: 0 } } };
        if (request.pathname.endsWith('/tags')) return { body: { tags: [{ tag: 'policy', wikis: 2, raws: 1 }] } };
        if (request.pathname.endsWith('/status')) {
          const cursor = request.query.get('cursor');
          if (request.query.get('kind') === null) return { body: { ...status(null, 'more'), staleWikis: { items: [], nextCursor: null }, hiddenWikis: { items: [], nextCursor: null } } };
          return { body: status(cursor, cursor === null ? 'one' : cursor === 'one' ? 'two' : null) };
        }
        return undefined;
      }),
    );
    const mcp = start();
    await open(mcp);
    const sent = (): string => fake.calls().at(-1)!.url.replace(`/api/v1/spaces/${SPACE_ID}`, '');

    assert.deepEqual((await mcp.tool('list_entries')).structuredContent, { items: [], nextCursor: 'bmV4dA' });
    assert.equal(sent(), '/wiki?limit=100');
    assert.equal(fake.calls().length, 2, 'one page, although the server has more');
    await mcp.tool('list_entries', { tags: ['policy/hr', '2026'], type: 'concept', limit: 500, cursor: 'bmV4dA' });
    assert.equal(sent(), '/wiki?limit=500&cursor=bmV4dA&type=concept&tag=policy%2Fhr%2C2026');

    await mcp.tool('graph');
    assert.equal(sent(), '/graph');
    await mcp.tool('graph', { focus: 'refund-policy', depth: 2, limit: 50, tags: ['policy'], type: 'concept', edges: ['relation', 'mention', 'relation'] });
    assert.equal(sent(), '/graph?focus=refund-policy&depth=2&limit=50&type=concept&tag=policy&kind=relation%2Cmention');

    assert.deepEqual((await mcp.tool('list_tags')).structuredContent, { tags: [{ tag: 'policy', wikis: 2, raws: 1 }] });

    // The overview is one request; one list is followed to its end.
    const overview = (await mcp.tool('status')).structuredContent;
    assert.equal(sent(), '/status');
    assert.deepEqual([overview.pendingRaws.nextCursor, overview.staleWikis.items], ['more', []]);
    const before = fake.calls().length;
    const pending = (await mcp.tool('status', { kind: 'pending_raws' })).structuredContent;
    assert.deepEqual(pending.counts, { pendingRaws: 3, staleWikis: 0, hiddenWikis: 0 });
    assert.deepEqual(pending.pendingRaws.items.map((item: any) => item.rawId), ['r_after_null', 'r_after_one', 'r_after_two']);
    assert.deepEqual([pending.pendingRaws.nextCursor, Object.keys(pending)], [null, ['counts', 'pendingRaws']]);
    assert.deepEqual(fake.calls().slice(before).map((call) => call.url.replace(`/api/v1/spaces/${SPACE_ID}`, '')), [
      '/api/v1/spaces',
      '/status?kind=pending_raws',
      '/status?kind=pending_raws&cursor=one',
      '/status?kind=pending_raws&cursor=two',
    ]);
    assert.ok(fake.calls().every((call) => call.method === 'GET'), 'nothing here writes');
  });

  it('is listed in the usage text, and takes the options of a command that works in a space', async () => {
    const help = await run(sandbox, ['--help']);
    assert.match(help.stdout, /\nMCP\n {2}mcp {2,}Run as a read-only Model Context Protocol server on standard input and output,\n/);
    for (const [argv, message] of [
      [['mcp', 'serve'], /"mcp" got an unexpected argument "serve"/],
      [['mcp', '--out', 'x'], /--out cannot be used with "mcp"/],
      [['mcp', '--url', 'not a url'], /--url: the server URL is not valid/],
    ] as const) {
      const wrong = await run(sandbox, [...argv], { stdin: { text: '' } });
      assert.equal(wrong.code, 2, argv.join(' '));
      assert.match(wrong.stderr, message);
      assert.equal(wrong.stdout, '');
    }
    // Nothing to read from: it ends at once, having said nothing.
    assert.deepEqual(await run(sandbox, ['mcp']), { code: 0, stdout: '', stderr: '', sleeps: [] });
    assert.deepEqual(await run(sandbox, ['mcp', '--json'], { stdin: { text: '' } }), { code: 0, stdout: '', stderr: '', sleeps: [] });
    // A person who starts it by hand is told what it is, on standard error.
    const byHand = await run(sandbox, ['mcp'], { stdin: 'tty' });
    assert.deepEqual([byHand.code, byHand.stdout], [0, '']);
    assert.match(byHand.stderr, /^llmwiki mcp speaks the Model Context Protocol on standard input and output\. An MCP client starts it/);
  });
});

describe('llmwiki mcp: a long body in pieces', () => {
  it('cuts between characters, never inside one', () => {
    assert.deepEqual(pieceOf('abcdef'), { body: 'abcdef', bodyChars: 6, truncated: false });
    assert.deepEqual(pieceOf('abcdef', 0, 4), { body: 'abcd', bodyChars: 6, truncated: true, nextOffset: 4 });
    assert.deepEqual(pieceOf('abcdef', 4, 4), { body: 'ef', bodyChars: 6, truncated: false });
    assert.deepEqual(pieceOf('abcdef', 6, 4), { body: '', bodyChars: 6, truncated: false });
    assert.deepEqual(pieceOf('abcdef', 60, 4), { body: '', bodyChars: 6, truncated: false });
    assert.deepEqual(pieceOf('', 0, 4), { body: '', bodyChars: 0, truncated: false });
    assert.equal(BODY_DEFAULT_CHARS, 30_000);
    assert.deepEqual(pieceOf('x'.repeat(30_001)).nextOffset, 30_000);

    // "😀" is two code units. A cut that would fall between them moves in front of the pair.
    assert.deepEqual(pieceOf('ab😀cd', 0, 3), { body: 'ab', bodyChars: 6, truncated: true, nextOffset: 2 });
    assert.deepEqual(pieceOf('ab😀cd', 2, 3), { body: '😀c', bodyChars: 6, truncated: true, nextOffset: 5 });
    assert.deepEqual(pieceOf('ab😀cd', 0, 4), { body: 'ab😀', bodyChars: 6, truncated: true, nextOffset: 4 });
    // An offset inside a pair starts at the pair, and a piece too small for a pair still takes it whole.
    assert.deepEqual(pieceOf('ab😀cd', 3, 2), { body: '😀', bodyChars: 6, truncated: true, nextOffset: 4 });
    assert.deepEqual(pieceOf('😀😀', 0, 1), { body: '😀', bodyChars: 4, truncated: true, nextOffset: 2 });
    assert.deepEqual(pieceOf('😀😀', 2, 1), { body: '😀', bodyChars: 4, truncated: false });
    // A lone half is not a pair: it is passed on as it is.
    assert.deepEqual(pieceOf('a\ud83db', 0, 2), { body: 'a\ud83d', bodyChars: 3, truncated: true, nextOffset: 2 });
  });

  it('describes every tool with a schema that the same code checks arguments against', () => {
    assert.deepEqual(TOOLS.map((tool) => tool.name), TOOL_NAMES);
    assert.deepEqual(Object.keys(TOOLS.find((tool) => tool.name === 'get_source')!.inputSchema.properties), ['id', 'path', 'rev', 'space', 'offset', 'maxChars']);
    assert.deepEqual(Object.keys(TOOLS.find((tool) => tool.name === 'graph')!.inputSchema.properties), ['space', 'focus', 'depth', 'limit', 'tags', 'type', 'edges']);
    assert.deepEqual(Object.keys(TOOLS.find((tool) => tool.name === 'list_entries')!.inputSchema.properties), ['space', 'tags', 'type', 'limit', 'cursor']);
  });
});

const LEAVE = '# Annual leave\n\nEvery employee has 15 days of annual leave. Unused days expire on 31 March of the following year.\n';
const EXPENSES = `# Travel expenses\n\n${'Claims are filed within thirty days of the return. '.repeat(6)}\nReceipts are kept for two years. 🧾\n`;

/** The whole way: a real server, a reader's token, and the tools as an MCP client calls them. */
describe('llmwiki mcp: against a real server, as a reader', () => {
  let server: TestServer;
  let url: string;
  let spaceId: string;
  let reader: string;
  let sandbox: Sandbox;
  let mcp: McpClient;
  let leaveId: string;

  before(async () => {
    server = await startTestServer();
    url = `http://127.0.0.1:${server.server.port}`;
    spaceId = await server.createSpace('handbook');
    const writer = (await server.createAgent('codex-a', { space: 'handbook', role: 'write' })).token.token;
    reader = (await server.createAgent('claude-b', { space: 'handbook', role: 'read' })).token.token;

    const importSource = async (path: string, body: string): Promise<string> => {
      const stored = await server.api('PUT', `/api/v1/spaces/${spaceId}/raw/by-path`, { token: writer, body: { path, body, expectedRev: 0, expectedStateSeq: 0 } });
      assert.ok(stored.status === 200 || stored.status === 201, stored.text);
      return stored.body.rawId;
    };
    leaveId = await importSource('policy/leave.md', LEAVE);
    await importSource('policy/expenses.md', EXPENSES);
    const tagged = await server.api('POST', `/api/v1/spaces/${spaceId}/tags`, { token: writer, body: { kind: 'raw', id: leaveId, add: ['policy/hr'] } });
    assert.equal(tagged.status, 200, tagged.text);

    // One entry, compiled the way an agent compiles it: through the command line, as the writer.
    const desk = makeSandbox();
    try {
      desk.saveLogin({ url, token: writer });
      const context = join(desk.root, 'context');
      const fetched = await run(desk, ['compile', 'context', '--raw-path', 'policy/leave.md', '--out', context, '--json']);
      assert.equal(fetched.code, 0, fetched.stderr);
      const draft = (relative: string, content: string): void => {
        const file = join(desk.root, 'draft', relative);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      };
      draft('01-entry/meta.json', JSON.stringify({ addSources: [leaveId], type: 'concept', title: 'Annual leave', summary: 'How many days of leave there are and when they expire', tags: ['policy/hr'] }));
      draft('01-entry/body.md', '## Rule\n\nEvery employee has 15 days of annual leave. Unused days expire on 31 March of the following year.\n');
      draft('inputs.json', JSON.stringify({ [leaveId]: { status: 'done' } }));
      const applied = await run(desk, ['compile', 'apply', '--context', context, '--draft', join(desk.root, 'draft')]);
      assert.equal(applied.code, 0, applied.stderr);
    } finally {
      desk.remove();
    }

    sandbox = makeSandbox();
    sandbox.saveLogin({ url, token: reader });
    mcp = connect(sandbox);
    assert.equal((await open(mcp)).protocolVersion, '2025-11-25');
  });
  after(async () => {
    assert.equal(await mcp.close(), 0, mcp.stderr());
    assert.ok(!mcp.stdout().includes(reader) && !mcp.stderr().includes(reader), 'the token is in nothing this process wrote');
    sandbox.remove();
    await server.stop();
  });

  const data = async (name: string, args?: unknown): Promise<any> => {
    const result = await mcp.tool(name, args);
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(JSON.parse(textOf(result)), result.structuredContent);
    return result.structuredContent;
  };

  it('lists the spaces of the token', async () => {
    assert.deepEqual(await data('list_spaces'), { spaces: [{ id: spaceId, name: 'handbook', role: 'read' }], defaultSpace: 'handbook' });
  });

  it('finds an entry and its source, and says so when there is nothing', async () => {
    const hit = await data('query', { query: 'annual leave' });
    assert.deepEqual(hit.wikis.map((wiki: any) => [wiki.title, wiki.sources.map((source: any) => `${source.path}@${source.citedRev}`)]), [['Annual leave', ['policy/leave.md@1']]]);
    assert.deepEqual(hit.raws.map((raw: any) => raw.path), ['policy/leave.md']);
    assert.match(hit.raws[0].excerpt.text, /15 days of annual leave/);
    assert.deepEqual((await data('query', { query: 'receipts', space: 'all' })).raws.map((raw: any) => raw.path), ['policy/expenses.md']);
    assert.deepEqual((await data('query', { query: 'leave', tags: ['policy'] })).raws.map((raw: any) => raw.path), ['policy/leave.md']);

    const nothing = await data('query', { query: 'zeppelin' });
    assert.deepEqual([nothing.wikis, nothing.raws], [[], []]);
  });

  it('reads an entry, and lists entries, tags and the graph', async () => {
    const listed = await data('list_entries', { tags: ['policy'] });
    assert.deepEqual([listed.items.map((item: any) => item.title), listed.nextCursor], [['Annual leave'], null]);
    const { wikiId, slug } = listed.items[0];

    const read = await data('get_entry', { entry: slug });
    assert.deepEqual([read.wikiId, read.title, read.truncated, read.bodyChars], [wikiId, 'Annual leave', false, read.body.length]);
    assert.match(read.body, /expire on 31 March/);
    assert.deepEqual(read.sources.map((source: any) => [source.path, source.citedRev, source.updated]), [['policy/leave.md', 1, false]]);
    assert.equal((await data('get_entry', { entry: wikiId, maxChars: 10 })).nextOffset, 10);

    assert.deepEqual(await data('list_tags'), { tags: [{ tag: 'policy/hr', wikis: 1, raws: 1 }] });

    const graph = await data('graph', { focus: slug, depth: 1 });
    assert.deepEqual([graph.spaceId, graph.focus, graph.nodes.map((node: any) => node.slug), graph.edges, graph.truncated], [spaceId, wikiId, [slug], [], false]);

    const missing = await mcp.tool('get_entry', { entry: 'no-such-entry' });
    assert.equal(missing.isError, true);
    // An entry that is not there may be a source nobody has compiled: the answer says where to look.
    assert.match(textOf(missing), /^not_found: .+\nNo wiki entry in this space has that id, slug or title\. A source document of that name may still exist/);
  });

  it('reads a source by path, piece by piece', async () => {
    const first = await data('get_source', { path: 'policy/expenses.md', maxChars: 120 });
    assert.deepEqual([first.path, first.bodyRev, first.body, first.bodyChars, first.truncated, first.nextOffset], ['policy/expenses.md', 1, EXPENSES.slice(0, 120), EXPENSES.length, true, 120]);
    let read = first.body;
    for (let piece = first; piece.truncated; read += piece.body) piece = await data('get_source', { path: 'policy/expenses.md', maxChars: 120, offset: piece.nextOffset });
    assert.equal(read, EXPENSES);
    assert.equal((await data('get_source', { id: leaveId })).body, LEAVE);
  });

  it('is told that the maintenance view is not for readers, as a tool error and not a crash', async () => {
    const denied = await mcp.tool('status');
    assert.equal(denied.isError, true);
    assert.match(textOf(denied), /^forbidden: .+\nThe status view needs the write role in the space\. list_spaces shows the role of the saved login\.$/);
    assert.deepEqual((await mcp.request('ping')).result, {});
  });
});

interface Exit {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** `llmwiki mcp` as a process of its own, fed like a client feeds it: lines on a pipe, then the end of the pipe. */
function spawnMcp(sandbox: Sandbox, lines: unknown[]): Promise<Exit> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'mcp'], {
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
      reject(new Error(`llmwiki mcp did not exit within 15 s\n${stdout}\n${stderr}`));
    }, 15_000);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  });
}

describe('llmwiki mcp: the executable', () => {
  let sandbox: Sandbox;
  let server: FakeServer;

  beforeEach(async () => {
    sandbox = makeSandbox();
    server = await startFakeServer(withSpaces([MANUAL]));
  });
  afterEach(async () => {
    await server.close();
    sandbox.remove();
  });

  it('writes nothing but protocol messages to standard output, and exits with 0 when standard input closes', async () => {
    const exit = await spawnMcp(sandbox, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ]);
    assert.deepEqual([exit.code, exit.stderr], [0, '']);
    assert.ok(exit.stdout.endsWith('\n'));
    const messages = exit.stdout.trimEnd().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(messages.map((message) => [message.jsonrpc, message.id]), [['2.0', 1], ['2.0', 2]]);
    assert.equal(messages[0].result.serverInfo.version, CLI_VERSION);
    assert.deepEqual(messages[1].result.tools.map((tool: any) => tool.name), TOOL_NAMES);
  });

  it('finishes the calls it was given before it exits, and leaves no connection that keeps it alive', async () => {
    sandbox.saveLogin({ url: server.url, token: TOKEN });
    const exit = await spawnMcp(sandbox, [
      { jsonrpc: '2.0', id: 'discover', method: 'server/discover', params: { _meta: STATELESS_META } },
      { jsonrpc: '2.0', id: 'spaces', method: 'tools/call', params: { name: 'list_spaces', arguments: {}, _meta: STATELESS_META } },
    ]);
    assert.deepEqual([exit.code, exit.stderr], [0, '']);
    const messages = exit.stdout.trimEnd().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(messages.map((message) => message.id), ['discover', 'spaces']);
    assert.deepEqual(messages[1].result.structuredContent, { spaces: [MANUAL], defaultSpace: 'manual' });
    assert.ok(!exit.stdout.includes(TOKEN));
  });
});
