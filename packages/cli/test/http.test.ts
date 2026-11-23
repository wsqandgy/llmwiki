import assert from 'node:assert/strict';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';

import { ApiError, CliError } from '../src/errors.ts';
import { RETRY_DELAYS_MS, createApiClient, type ApiClient } from '../src/http.ts';
import { META, TOKEN, failure, startFakeServer, type FakeHandler, type FakeReply, type FakeServer } from './support.ts';

describe('HTTP client', () => {
  let server: FakeServer | undefined;
  let client: ApiClient | undefined;
  let sleeps: number[];

  async function start(handler: FakeHandler, cliVersion = '1.0.0'): Promise<{ server: FakeServer; client: ApiClient }> {
    sleeps = [];
    server = await startFakeServer(handler);
    client = createApiClient({
      baseUrl: server.url,
      token: TOKEN,
      cliVersion,
      sleep: async (ms) => void sleeps.push(ms),
    });
    return { server, client };
  }

  async function caught(promise: Promise<unknown>): Promise<CliError> {
    try {
      await promise;
    } catch (error) {
      assert.ok(error instanceof CliError, `expected a CliError, got ${String(error)}`);
      return error;
    }
    return assert.fail('expected the request to fail');
  }

  afterEach(async () => {
    client?.close();
    await server?.close();
    server = undefined;
    client = undefined;
  });

  it('sends JSON with the bearer token and returns the parsed response', async () => {
    const { server, client } = await start((request) =>
      request.pathname === '/api/v1/spaces/s_1/query' ? { body: { echoed: request.json, method: request.method } } : undefined,
    );
    const reply = await client.request<{ echoed: unknown; method: string }>('POST', '/spaces/s_1/query', {
      body: { query: '住宿 标准', limit: 3 },
      query: { cursor: 'a b', limit: 5, absent: undefined },
    });
    assert.deepEqual(reply, { echoed: { query: '住宿 标准', limit: 3 }, method: 'POST' });

    const [call] = server.calls();
    assert.equal(call!.headers.authorization, `Bearer ${TOKEN}`);
    assert.match(call!.headers['content-type']!, /^application\/json/);
    assert.equal(call!.headers['content-length'], String(call!.raw.length));
    assert.equal(call!.headers['user-agent'], 'llmwiki-cli/1.0.0');
    assert.equal(call!.url, '/api/v1/spaces/s_1/query?cursor=a+b&limit=5');
  });

  it('checks the server version once, before anything else, and without the token', async () => {
    const { server, client } = await start((request) => (request.pathname === '/api/v1/spaces' ? { body: { spaces: [] } } : undefined));
    await client.request('GET', '/spaces');
    await client.request('GET', '/spaces');
    assert.deepEqual(
      server.requests.map((request) => request.pathname),
      ['/api/v1/meta', '/api/v1/spaces', '/api/v1/spaces'],
    );
    assert.equal(server.requests[0]!.headers.authorization, undefined);
    assert.deepEqual(await client.meta(), META);
  });

  it('refuses to work with a server that needs a newer CLI', async () => {
    const { server, client } = await start(
      (request) => (request.pathname === '/api/v1/meta' ? { body: { ...META, serverVersion: '2.4.0', minCliVersion: '1.3.0' } } : { body: {} }),
      '1.2.9',
    );
    const error = await caught(client.request('GET', '/spaces'));
    assert.equal(error.code, 'cli_too_old');
    assert.match(error.message, /needs llmwiki 1\.3\.0 or newer/);
    assert.match(error.message, /this is 1\.2\.9/);
    assert.match(error.message, /Upgrade the CLI/);
    assert.deepEqual(error.details, { cliVersion: '1.2.9', minCliVersion: '1.3.0', serverVersion: '2.4.0' });
    assert.deepEqual(server.calls(), [], 'nothing is sent to a server this CLI is too old for');
    // The verdict stands for the whole run.
    assert.equal((await caught(client.request('GET', '/spaces'))).code, 'cli_too_old');
    assert.equal(server.requests.length, 1);
  });

  it('accepts a server whose minimum version it meets', async () => {
    const { client } = await start(
      (request) => (request.pathname === '/api/v1/meta' ? { body: { ...META, minCliVersion: '1.3.0' } } : { body: { ok: true } }),
      '1.3.0',
    );
    assert.deepEqual(await client.request('GET', '/spaces'), { ok: true });
  });

  it('says so when the address is not an LLMWiki server', async () => {
    const notFound = await start((request) => (request.pathname === '/api/v1/meta' ? failure('not_found', 'No such endpoint') : undefined));
    const error = await caught(notFound.client.request('GET', '/spaces'));
    assert.equal(error.code, 'bad_response');
    assert.match(error.message, /does not look like an LLMWiki server/);
    notFound.client.close();
    await notFound.server.close();

    const html = await start(() => ({ status: 200, text: '<html>welcome</html>' }));
    assert.equal((await caught(html.client.request('GET', '/spaces'))).code, 'bad_response');
    assert.deepEqual(sleeps, [], 'a wrong address is not retried');
  });

  it('turns an error response into an error carrying status, code, message, retryable and details', async () => {
    const { client } = await start((request) =>
      request.pathname === '/api/v1/meta'
        ? undefined
        : failure('version_conflict', '"a.md" changed since this import started', { path: 'a.md', currentRev: 4, currentStateSeq: 6 }),
    );
    const error = await caught(client.request('PUT', '/spaces/s_1/raw/by-path', { body: { path: 'a.md' } }));
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'version_conflict');
    assert.equal(error.message, '"a.md" changed since this import started');
    assert.equal(error.retryable, false);
    assert.deepEqual(error.details, { path: 'a.md', currentRev: 4, currentStateSeq: 6 });
  });

  it('retries what the server calls retryable with exponential backoff, sending the same bytes every time', async () => {
    const answers = [failure('busy', 'The database is busy; retry shortly'), failure('rate_limited', 'Slow down'), failure('maintenance', 'Reindexing')];
    const { server, client } = await start((request) => {
      if (request.pathname === '/api/v1/meta') return undefined;
      return answers.shift() ?? { body: { outcome: 'updated' } };
    });
    const body = { path: 'policy/差旅.md', body: '# 差旅\n\n"quoted" \\ text\n', expectedRev: 3, expectedStateSeq: 5 };
    assert.deepEqual(await client.request('PUT', '/spaces/s_1/raw/by-path', { body }), { outcome: 'updated' });

    assert.deepEqual(sleeps, [500, 1000, 2000]);
    const calls = server.calls();
    assert.equal(calls.length, 4);
    for (const call of calls) {
      assert.ok(call.raw.equals(calls[0]!.raw), 'every attempt carries exactly the same body');
      assert.equal(call.url, calls[0]!.url);
      assert.equal(call.method, 'PUT');
      assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    }
    assert.deepEqual(calls[0]!.json, body);
    assert.equal(server.requests.filter((request) => request.pathname === '/api/v1/meta').length, 1);
  });

  it('waits as long as the server asks when that is longer than the backoff step', async () => {
    const limited = (seconds: string): FakeReply => ({
      status: 429,
      body: { code: 'rate_limited', message: 'Too many requests with this token', retryable: true },
      headers: { 'retry-after': seconds },
    });
    const answers = [limited('3'), limited('1'), limited('3600'), limited('soon')];
    const { client } = await start((request) => (request.pathname === '/api/v1/meta' ? undefined : (answers.shift() ?? { body: { ok: true } })));
    assert.deepEqual(await client.request('GET', '/spaces'), { ok: true });
    // 3 s asked against a 0.5 s step; 1 s against 1 s; an hour is capped at a minute; nonsense is ignored.
    assert.deepEqual(sleeps, [3000, 1000, 60_000, 4000]);
  });

  it('gives up after four retries and reports the last answer', async () => {
    const { server, client } = await start((request) =>
      request.pathname === '/api/v1/meta' ? undefined : failure('busy', 'The database is busy; retry shortly'),
    );
    const error = await caught(client.request('GET', '/spaces'));
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 503);
    assert.equal(error.code, 'busy');
    assert.equal(error.retryable, true);
    assert.deepEqual(sleeps, [500, 1000, 2000, 4000]);
    assert.deepEqual(sleeps, [...RETRY_DELAYS_MS]);
    assert.equal(server.calls().length, 5);
    assert.match(error.hints.join(' '), /5 attempts/);
  });

  it('retries a connection that fails before a response arrives', async () => {
    let dropped = 0;
    const { server, client } = await start((request) => {
      if (request.pathname === '/api/v1/meta') return undefined;
      if (dropped < 2) {
        dropped += 1;
        return 'drop';
      }
      return { body: { requestId: request.json.requestId } };
    });
    const reply = await client.request<{ requestId: string }>('POST', '/spaces/s_1/compile/apply', {
      body: { requestId: 'a'.repeat(64), operations: [] },
    });
    assert.equal(reply.requestId, 'a'.repeat(64));
    assert.deepEqual(sleeps, [500, 1000]);
    const calls = server.calls();
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => call.raw.equals(calls[0]!.raw)));
  });

  it('reports an unreachable server as a retryable network error after the last attempt', async () => {
    const { server, client } = await start(() => undefined);
    await server.close();
    const error = await caught(client.request('GET', '/spaces'));
    assert.equal(error.code, 'network_error');
    assert.equal(error.retryable, true);
    assert.match(error.message, /cannot reach http:\/\/127\.0\.0\.1:\d+/);
    assert.deepEqual(sleeps, [500, 1000, 2000, 4000]);
  });

  it('does not retry an address that speaks another protocol', async () => {
    const plain = await start(() => undefined);
    const overTls = createApiClient({
      baseUrl: plain.server.url.replace('http://', 'https://'),
      token: TOKEN,
      cliVersion: '1.0.0',
      sleep: async (ms) => void sleeps.push(ms),
    });
    try {
      const error = await caught(overTls.request('GET', '/spaces'));
      assert.equal(error.code, 'network_error');
      assert.equal(error.retryable, false);
      assert.match(error.message, /did not answer with TLS; if the server only speaks plain HTTP, use an http:\/\/ URL/);
    } finally {
      overTls.close();
    }

    const notHttp = createTcpServer((socket) => {
      // Reading is what lets this side notice that the client hung up.
      socket.resume();
      socket.end('220 mail.example.com ESMTP\r\n');
    });
    await new Promise<void>((resolve) => notHttp.listen(0, '127.0.0.1', resolve));
    const other = createApiClient({
      baseUrl: `http://127.0.0.1:${(notHttp.address() as AddressInfo).port}`,
      token: TOKEN,
      cliVersion: '1.0.0',
      sleep: async (ms) => void sleeps.push(ms),
    });
    try {
      const error = await caught(other.request('GET', '/spaces'));
      assert.equal(error.code, 'network_error');
      assert.equal(error.retryable, false);
      assert.match(error.message, /did not answer with HTTP; check the URL and the port/);
    } finally {
      other.close();
      await new Promise<void>((resolve) => notHttp.close(() => resolve()));
    }
    assert.deepEqual(sleeps, []);
  });

  it('never retries anything else', async () => {
    const cases = [
      failure('version_conflict', 'changed'),
      failure('invalid_request', 'bad'),
      failure('unauthenticated', 'A valid access token is required'),
      failure('internal', 'Internal error'),
      failure('quota_exceeded', 'full'),
      // A busy signal the server itself does not call retryable.
      { status: 503, body: { code: 'busy', message: 'going away', retryable: false } },
      // A gateway page instead of an error body.
      { status: 502, text: '<html>Bad Gateway</html>' },
    ];
    for (const answer of cases) {
      const { server, client } = await start((request) => (request.pathname === '/api/v1/meta' ? undefined : answer));
      const error = await caught(client.request('POST', '/spaces/s_1/query', { body: { query: 'x' } }));
      assert.equal(error.retryable, false);
      assert.deepEqual(sleeps, []);
      assert.equal(server.calls().length, 1);
      client.close();
      await server.close();
    }
  });

  it('reports a response without an error body by its status, and does not follow redirects', async () => {
    const elsewhere = await startFakeServer(() => ({ body: { spaces: [] } }));
    try {
      const { client } = await start((request) =>
        request.pathname === '/api/v1/meta'
          ? undefined
          : { status: 302, text: '', headers: { location: `${elsewhere.url}/api/v1/spaces` } },
      );
      const error = await caught(client.request('GET', '/spaces'));
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 302);
      assert.equal(error.code, 'bad_response');
      assert.match(error.message, /HTTP 302/);
      assert.match(error.message, /redirects are not followed/);
      assert.deepEqual(elsewhere.requests, [], 'the token must not travel to wherever a redirect points');
    } finally {
      await elsewhere.close();
    }
  });

  it('honours a path prefix in the server URL', async () => {
    server = await startFakeServer((request) =>
      request.pathname === '/wiki/api/v1/meta' ? { body: META } : request.pathname === '/wiki/api/v1/spaces' ? { body: { spaces: [] } } : undefined,
    );
    client = createApiClient({ baseUrl: `${server.url}/wiki`, token: TOKEN, cliVersion: '1.0.0' });
    assert.deepEqual(await client.request('GET', '/spaces'), { spaces: [] });
  });
});
