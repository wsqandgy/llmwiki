import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { backupDataDir, restoreDataDir } from '../src/backup/service.ts';
import { main } from '../src/cli/main.ts';
import { openDatabase } from '../src/db/driver.ts';
import { LOGIN_FAILURES_OVERALL, LOGIN_FAILURES_PER_ADDRESS, LOGIN_WINDOW_MS, LoginLimiter } from '../src/web/login-limit.ts';
import { assertAcceptablePassword, generatePassword, hashPassword } from '../src/web/password.ts';
import { call, makeTempDir, modeOf, startTestServer, type CallResult, type TestServer } from './support.ts';

const PASSWORD = 'correct horse battery staple';

/** A browser as far as these tests need one: it keeps the cookie and says where the page came from. */
class Browser {
  cookie: string | undefined;
  csrf: string | undefined;
  readonly #port: number;
  readonly #origin: string;
  readonly #host: string;

  constructor(port: number, origin?: string) {
    this.#port = port;
    this.#host = origin === undefined ? `127.0.0.1:${port}` : new URL(origin).host;
    this.#origin = origin ?? `http://127.0.0.1:${port}`;
  }

  async send(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<CallResult> {
    const changing = method !== 'GET';
    const reply = await call({ port: this.#port }, method, path, {
      ...(body === undefined ? {} : { body }),
      headers: {
        host: this.#host,
        ...(this.cookie === undefined ? {} : { cookie: this.cookie }),
        ...(changing ? { origin: this.#origin, 'sec-fetch-site': 'same-origin' } : {}),
        ...(changing && this.csrf !== undefined ? { 'x-llmwiki-csrf': this.csrf } : {}),
        ...extra,
      },
    });
    const set = reply.headers['set-cookie'];
    if (set !== undefined && path === '/web/login' && reply.status === 200) this.cookie = set[0]!.split(';')[0]!;
    return reply;
  }

  async signIn(credentials: { token: string } | { password: string }): Promise<CallResult> {
    const reply = await this.send('POST', '/web/login', credentials);
    if (reply.status === 200) this.csrf = reply.body.csrf;
    return reply;
  }
}

describe('web interface', () => {
  let server: TestServer;
  let manual: string;
  let closed: string;
  let writer: string;
  let writerCredential: string;
  let reader: string;
  let travel: string;

  const browser = (origin?: string): Browser => new Browser(server.server.port, origin);
  const adminCli = async (argv: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> => {
    let stdout = '';
    let stderr = '';
    const code = await main(argv, {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => (stderr += text) },
      env: { LLMWIKI_DATA_DIR: server.dataDir },
      ...(stdin === undefined ? {} : { stdin: (async function* () { yield stdin; })() }),
    });
    return { code, stdout, stderr };
  };

  before(async () => {
    server = await startTestServer();
    manual = await server.createSpace('manual');
    closed = await server.createSpace('closed');
    const created = await server.createAgent('codex-a', { space: 'manual', role: 'write' });
    writer = created.token.token;
    writerCredential = created.token.credentialId;
    reader = (await server.createAgent('reader-c', { space: 'manual', role: 'read' })).token.token;
    travel = (
      await server.api('PUT', `/api/v1/spaces/${manual}/raw/by-path`, {
        token: writer,
        body: { path: 'policy/travel.md', body: '# 差旅报销\n\n出差返回后三十天内提交报销。\n', expectedRev: 0, expectedStateSeq: 0 },
      })
    ).body.rawId;
  });

  after(async () => {
    await server.stop();
  });

  describe('the page', () => {
    it('is served with a policy that lets nothing in from elsewhere, and its files by exact name', async () => {
      const page = await server.api('GET', '/');
      assert.equal(page.status, 200);
      assert.match(page.headers['content-type']!, /^text\/html/);
      assert.match(page.text, /<script type="module" src="\/web\/assets\/app\.js"><\/script>/);
      const policy = String(page.headers['content-security-policy']);
      for (const rule of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) {
        assert.ok(policy.includes(rule), `${rule} is missing from: ${policy}`);
      }
      assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|\*/);
      assert.equal(page.headers['x-frame-options'], 'DENY');
      assert.equal(page.headers['x-content-type-options'], 'nosniff');
      assert.equal(page.headers['referrer-policy'], 'no-referrer');
      // No inline script or style: the policy would refuse them, and so does this test.
      assert.doesNotMatch(page.text, /<script(?![^>]*\bsrc=)[^>]*>|<style|\son[a-z]+=|style="/i);

      const script = await server.api('GET', '/web/assets/app.js');
      assert.equal(script.status, 200);
      assert.match(script.headers['content-type']!, /^text\/javascript/);
      assert.ok(script.headers['content-security-policy']);
      const unchanged = await server.api('GET', '/web/assets/app.js', { headers: { 'if-none-match': script.headers.etag! } });
      assert.deepEqual([unchanged.status, unchanged.text], [304, '']);
      assert.match((await server.api('GET', '/web/assets/style.css')).headers['content-type']!, /^text\/css/);

      for (const path of ['/web/assets/nothing.js', '/web/assets/..%2Findex.html', '/web/assets/%2e%2e%2f%2e%2e%2fpackage.json', '/index.html', '/web']) {
        assert.equal((await server.api('GET', path)).status, 404, path);
      }
    });

    it('says whether the administrator can sign in, and nothing else, before anyone has', async () => {
      const info = await server.api('GET', '/web/info');
      assert.deepEqual([info.status, Object.keys(info.body).sort(), info.body.adminLogin], [200, ['adminLogin', 'serverVersion'], false]);
      assert.equal((await server.api('GET', '/web/session')).status, 401);
    });
  });

  describe('signing in with an access token', () => {
    it('gives the browser a session that has what the token has', async () => {
      const page = browser();
      const signedIn = await page.signIn({ token: reader });
      assert.equal(signedIn.status, 200, signedIn.text);
      assert.deepEqual([signedIn.body.kind, signedIn.body.name], ['agent', 'reader-c']);
      const cookie = signedIn.headers['set-cookie']![0]!;
      assert.match(cookie, /^llmwiki_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=604800; HttpOnly; SameSite=Strict$/);
      // The token is not in the cookie, and neither it nor the cookie value is in the database.
      assert.ok(!cookie.includes(reader));
      assert.ok(!signedIn.text.includes(reader));

      const session = await page.send('GET', '/web/session');
      assert.deepEqual([session.status, session.body.kind, session.body.csrf], [200, 'agent', page.csrf]);

      // The content API, through the cookie: the same grants as the token.
      const spaces = await page.send('GET', '/api/v1/spaces');
      assert.deepEqual(spaces.body.spaces, [{ id: manual, name: 'manual', role: 'read' }]);
      assert.equal((await page.send('GET', `/api/v1/spaces/${manual}/raw/${travel}`)).body.path, 'policy/travel.md');
      assert.equal((await page.send('GET', `/api/v1/spaces/${closed}/raw`)).status, 403);
      const found = await page.send('POST', `/api/v1/spaces/${manual}/query`, { query: '差旅报销' });
      assert.deepEqual([found.status, found.body.raws.length], [200, 1]);
      // A reader may not write, session or not.
      const tagged = await page.send('POST', `/api/v1/spaces/${manual}/tags`, { kind: 'raw', id: travel, add: ['制度'] });
      assert.deepEqual([tagged.status, tagged.body.code], [403, 'forbidden']);

      const db = openDatabase({ path: join(server.dataDir, 'llmwiki.db'), readOnly: true });
      try {
        const stored = JSON.stringify(db.all('SELECT * FROM web_sessions'));
        assert.ok(!stored.includes(page.cookie!.split('=')[1]!), 'the cookie value must not be stored');
      } finally {
        db.close();
      }
    });

    it('lets a writer change tags from the page, as itself', async () => {
      const page = browser();
      await page.signIn({ token: writer });
      const tagged = await page.send('POST', `/api/v1/spaces/${manual}/tags`, { kind: 'raw', id: travel, add: ['制度/财务'] });
      assert.deepEqual([tagged.status, tagged.body.tags], [200, ['制度/财务']]);
      const audit = await server.admin('GET', '/admin/audit?limit=1');
      assert.deepEqual([audit.body.events[0].action, audit.body.events[0].actorName], ['tags.change', 'codex-a']);
    });

    it('refuses a change that could have come from another site', async () => {
      const page = browser();
      await page.signIn({ token: writer });
      const path = `/api/v1/spaces/${manual}/tags`;
      const body = { kind: 'raw', id: travel, add: ['x'] };
      /** `csrf`: the token to send in the header; null sends none. */
      const refused = async (headers: Record<string, string>, csrf: string | null = page.csrf!) => {
        const reply = await call({ port: server.server.port }, 'POST', path, {
          body,
          headers: { host: `127.0.0.1:${server.server.port}`, cookie: page.cookie!, ...(csrf === null ? {} : { 'x-llmwiki-csrf': csrf }), ...headers },
        });
        assert.deepEqual([reply.status, reply.body.code], [403, 'forbidden'], JSON.stringify(headers));
      };
      const own = `http://127.0.0.1:${server.server.port}`;
      await refused({ origin: own }, null);
      await refused({ origin: own }, 'not-the-token');
      // The right token, and no word of where the request comes from.
      await refused({});
      await refused({ origin: 'http://evil.example' });
      await refused({ origin: 'null' });
      await refused({ origin: own, 'sec-fetch-site': 'cross-site' });
      await refused({ origin: own, 'sec-fetch-site': 'same-site' });
      // Reading is refused to a page of another site too, whatever it could do with the answer.
      const read = await call({ port: server.server.port }, 'GET', '/api/v1/spaces', { headers: { cookie: page.cookie!, 'sec-fetch-site': 'cross-site' } });
      assert.equal(read.status, 403);
      // A forwarded host is not believed unless the server was told a proxy is in front of it.
      await refused({ origin: 'https://kb.example.com', 'x-forwarded-host': 'kb.example.com' });
      assert.deepEqual((await page.send('GET', `/api/v1/spaces/${manual}/raw/${travel}`)).body.tags, ['制度/财务']);
    });

    it('never lets a cookie stand in for a wrong token, and refuses a wrong or revoked token at the door', async () => {
      const page = browser();
      await page.signIn({ token: reader });
      const both = await page.send('GET', '/api/v1/spaces', undefined, { authorization: 'Bearer lwk_not-a-real-token-000000000000000000000000000' });
      assert.equal(both.status, 401);

      for (const attempt of [{ token: 'lwk_' + 'A'.repeat(43) }, { token: 'nonsense' }, { token: 42 }, { password: 'whatever it is' }]) {
        const reply = await browser().send('POST', '/web/login', attempt);
        assert.deepEqual([reply.status, reply.body.message], [401, 'Sign-in failed'], JSON.stringify(attempt));
        assert.equal(reply.headers['set-cookie'], undefined);
      }
      assert.equal((await browser().send('POST', '/web/login', { token: reader, password: 'x' })).status, 400);
      assert.equal((await browser().send('POST', '/web/login', {})).status, 400);
      // Signing in is itself a request that must come from the page.
      const elsewhere = await call({ port: server.server.port }, 'POST', '/web/login', { body: { token: reader }, headers: { origin: 'http://evil.example' } });
      assert.equal(elsewhere.status, 403);
    });

    it('ends when the person signs out, and when the token is revoked', async () => {
      const page = browser();
      await page.signIn({ token: writer });
      const other = browser();
      await other.signIn({ token: writer });

      const out = await page.send('POST', '/web/logout');
      assert.equal(out.status, 200);
      assert.match(out.headers['set-cookie']!.join('\n'), /llmwiki_session=; Path=\/; Max-Age=0/);
      assert.equal((await page.send('GET', '/web/session')).status, 401);
      assert.equal((await other.send('GET', '/web/session')).status, 200);

      await server.admin('POST', '/admin/agents/codex-a/tokens/revoke', { credentialId: writerCredential });
      assert.equal((await other.send('GET', '/web/session')).status, 401);
      assert.equal((await other.send('GET', '/api/v1/spaces')).status, 401);
      writer = (await server.admin('POST', '/admin/agents/codex-a/tokens')).body.token;
    });
  });

  describe('the administrator', () => {
    it('cannot sign in until a password is set on the server itself', async () => {
      const refused = await browser().signIn({ password: PASSWORD });
      assert.deepEqual([refused.status, refused.body.message], [401, 'Sign-in failed']);

      // The route that sets it is not on the public port, with or without a session.
      assert.equal((await server.api('PUT', '/admin/web/password', { body: { password: PASSWORD } })).status, 404);
      assert.equal((await server.api('PUT', '/web/admin/web/password', { body: { password: PASSWORD } })).status, 404);

      assert.equal((await server.admin('PUT', '/admin/web/password', { password: 'too short' })).status, 400);
      const set = await server.admin('PUT', '/admin/web/password', { password: PASSWORD });
      assert.deepEqual([set.status, set.body], [200, { sessionsEnded: 0 }]);
      assert.equal((await server.api('GET', '/web/info')).body.adminLogin, true);

      const db = openDatabase({ path: join(server.dataDir, 'llmwiki.db'), readOnly: true });
      try {
        const stored = db.get<{ value: string }>(`SELECT value FROM meta WHERE key = 'web_admin_password'`)!.value;
        assert.match(stored, /^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
        assert.ok(!stored.includes(PASSWORD));
      } finally {
        db.close();
      }
    });

    it('reads every space, writes to none, and manages the server through a chosen set of routes', async () => {
      const page = browser();
      const signedIn = await page.signIn({ password: PASSWORD });
      assert.deepEqual([signedIn.status, signedIn.body.kind, signedIn.body.name], [200, 'admin', 'administrator']);
      assert.match(signedIn.headers['set-cookie']![0]!, /Max-Age=43200; HttpOnly; SameSite=Strict$/);

      const spaces = await page.send('GET', '/api/v1/spaces');
      assert.deepEqual(spaces.body.spaces.map((space: { name: string; role: string }) => [space.name, space.role]), [['closed', 'read'], ['manual', 'read']]);
      assert.equal((await page.send('GET', `/api/v1/spaces/${manual}/raw/${travel}`)).status, 200);
      // The maintenance view is for writers; the administrator may look as well.
      assert.equal((await page.send('GET', `/api/v1/spaces/${manual}/status`)).status, 200);
      assert.equal((await page.send('POST', `/api/v1/spaces/${manual}/query`, { query: '差旅报销' })).status, 200);
      assert.equal((await page.send('GET', '/api/v1/spaces/s_0000000000000000/raw')).status, 403);
      // Content is written by agents.
      for (const [method, path, body] of [
        ['POST', `/api/v1/spaces/${manual}/tags`, { kind: 'raw', id: travel, add: ['x'] }],
        ['PUT', `/api/v1/spaces/${manual}/raw/by-path`, { path: 'a.md', body: 'text', expectedRev: 0, expectedStateSeq: 0 }],
        ['POST', `/api/v1/spaces/${manual}/compile/context`, { rawIds: [travel] }],
      ] as const) {
        assert.equal((await page.send(method, path, body)).status, 403, path);
      }
      // What the administrator asks is not counted among the agents' queries.
      const stats = await page.send('GET', '/web/admin/spaces/manual/stats');
      assert.equal(stats.status, 200);
      assert.ok(stats.body.queries.every((row: { agentId: string }) => row.agentId !== 'admin'));

      // Managing: a space, an agent with a token, a grant, an archive and what it left behind.
      assert.equal((await page.send('POST', '/web/admin/spaces', { name: 'handbook' })).status, 201);
      const agent = await page.send('POST', '/web/admin/agents', { name: 'web-made', grant: { space: 'handbook', role: 'read' } });
      assert.equal(agent.status, 201);
      assert.match(agent.body.token.token, /^lwk_/);
      assert.equal((await server.api('GET', '/api/v1/spaces', { token: agent.body.token.token })).body.spaces[0].name, 'handbook');
      assert.equal((await page.send('PUT', '/web/admin/agents/web-made/grants', { space: 'manual', role: 'read' })).status, 200);
      assert.equal((await page.send('POST', '/web/admin/spaces/manual/raw/archive', { rawId: travel })).status, 200);
      const withdrawn = await page.send('GET', '/web/admin/spaces/manual/withdrawn');
      assert.deepEqual(withdrawn.body.raws.map((raw: { path: string; status: string }) => [raw.path, raw.status]), [['policy/travel.md', 'archived']]);
      assert.equal((await page.send('POST', '/web/admin/spaces/manual/raw/restore', { rawId: travel })).status, 200);
      const audit = await page.send('GET', '/web/admin/audit?space=manual&limit=2');
      assert.deepEqual(audit.body.events.map((event: { action: string }) => event.action), ['raw.restore', 'raw.archive']);
      assert.equal(typeof audit.body.nextBefore, 'number');
      assert.equal((await page.send('GET', '/web/admin/audit?limit=0')).status, 400);

      // What cannot be undone, or reaches every agent, stays on the server itself.
      for (const [method, path] of [
        ['POST', '/web/admin/spaces/manual/raw/purge'],
        ['POST', '/web/admin/spaces/manual/wiki/purge-revisions'],
        ['PUT', '/web/admin/rules'],
        ['POST', '/web/admin/rules/reset'],
        ['PUT', '/web/admin/web/password'],
        ['DELETE', '/web/admin/web/password'],
        ['POST', '/web/admin/web/sessions/revoke'],
        ['GET', '/web/admin/web'],
      ] as const) {
        assert.equal((await page.send(method, path, {})).status, 404, `${method} ${path}`);
      }
      assert.equal((await page.send('GET', '/web/admin/rules')).status, 200);
      // The plain admin routes are not on this port at all.
      assert.equal((await page.send('GET', '/admin/spaces')).status, 404);

      // A change needs the session's token like any other.
      const forged = await call({ port: server.server.port }, 'POST', '/web/admin/spaces', {
        body: { name: 'forged' },
        headers: { cookie: page.cookie!, origin: `http://127.0.0.1:${server.server.port}` },
      });
      assert.equal(forged.status, 403);
    });

    it('keeps the admin routes from everyone else', async () => {
      const asAgent = browser();
      await asAgent.signIn({ token: writer });
      assert.deepEqual([(await asAgent.send('GET', '/web/admin/spaces')).status, (await asAgent.send('POST', '/web/admin/spaces', { name: 'x' })).status], [403, 403]);
      assert.equal((await server.api('GET', '/web/admin/spaces', { token: writer })).status, 403);
      assert.equal((await server.api('GET', '/web/admin/spaces')).status, 401);
    });

    it('is signed out when the password changes or is removed', async () => {
      const page = browser();
      await page.signIn({ password: PASSWORD });
      const generated = await server.admin('PUT', '/admin/web/password');
      assert.equal(generated.status, 200);
      assert.match(generated.body.password, /^[A-Za-z0-9_-]{20}$/);
      assert.ok(generated.body.sessionsEnded >= 1);
      assert.equal((await page.send('GET', '/web/session')).status, 401);
      assert.equal((await browser().signIn({ password: PASSWORD })).status, 401);

      const again = browser();
      assert.equal((await again.signIn({ password: generated.body.password })).status, 200);
      const removed = await server.admin('DELETE', '/admin/web/password');
      assert.deepEqual(removed.body, { removed: true, sessionsEnded: 1 });
      assert.equal((await again.send('GET', '/web/admin/spaces')).status, 401);
      assert.equal((await server.api('GET', '/web/info')).body.adminLogin, false);
      assert.deepEqual((await server.admin('DELETE', '/admin/web/password')).body, { removed: false, sessionsEnded: 0 });
    });

    it('is set up from the command line of the server', async () => {
      const status = await adminCli(['admin', 'web', 'status']);
      assert.match(status.stdout, /Web interface: {11}served\nAdministrator sign-in: {3}not possible: no password is set\n/);

      const typed = await adminCli(['admin', 'web', 'password', '--password-stdin'], `${PASSWORD}\n`);
      assert.deepEqual([typed.code, typed.stdout], [0, 'The administrator password of the web interface is set.\n']);
      assert.equal((await browser().signIn({ password: PASSWORD })).status, 200);
      assert.equal((await adminCli(['admin', 'web', 'password', '--password-stdin'], 'short\n')).code, 1);
      assert.equal((await adminCli(['admin', 'web', 'password', '--password-stdin'], '')).code, 2);

      // Generated: on standard output and nowhere else, once.
      const generated = await adminCli(['admin', 'web', 'password']);
      assert.equal(generated.code, 0);
      assert.match(generated.stdout, /^[A-Za-z0-9_-]{20}\n$/);
      assert.match(generated.stderr, /will not be shown again/);
      assert.ok(!generated.stderr.includes(generated.stdout.trim()));
      assert.equal((await browser().signIn({ password: generated.stdout.trim() })).status, 200);

      // Or into a file only its owner can read, which is never overwritten.
      const scratch = mkdtempSync(join(tmpdir(), 'lw-web-'));
      try {
        const file = join(scratch, 'admin.password');
        const filed = await adminCli(['admin', 'web', 'password', '--password-file', file]);
        assert.equal(filed.code, 0, filed.stderr);
        assert.ok(!filed.stdout.includes(readFileSync(file, 'utf8').trim()));
        assert.equal(modeOf(file), 0o600);
        assert.equal((await browser().signIn({ password: readFileSync(file, 'utf8').trim() })).status, 200);
        assert.equal((await adminCli(['admin', 'web', 'password', '--password-file', file])).code, 1);
        assert.equal((await adminCli(['admin', 'web', 'password', '--password-file', file, '--password-stdin'], 'x')).code, 2);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }

      const ended = await adminCli(['admin', 'web', 'logout', '--kind', 'admin']);
      assert.match(ended.stdout, /^Ended \d+ web session\(s\)\.\n$/);
      assert.equal((await adminCli(['admin', 'web', 'logout', '--kind', 'everyone'])).code, 2);
      assert.match((await adminCli(['admin', 'web', 'disable'])).stdout, /Nobody can sign in as administrator over the network now/);
      assert.equal((await adminCli(['admin', 'web', 'disable'])).stdout, 'No administrator password was set.\n');

      const audit = await adminCli(['admin', 'audit', '--limit', '3']);
      assert.match(audit.stdout, /^AT\s+WHO\s+ACTION\s+SPACE\s+TARGET\s+DETAIL\n/);
      assert.match(audit.stdout, /admin\s+web\.password_removed/);
      // Neither a password nor a token nor a cookie ever reaches the audit trail or the log.
      const everything = JSON.stringify((await server.admin('GET', '/admin/audit?limit=500')).body) + server.logs.join('\n');
      assert.ok(!everything.includes(PASSWORD) && !everything.includes(generated.stdout.trim()) && !everything.includes(writer));
      assert.equal((await adminCli(['admin', 'withdrawn', '--space', 'manual'])).stdout, 'Nothing is archived or hidden in manual.\n');
    });
  });
});

describe('web interface: where it is reached from', () => {
  it('refuses a sign-in over plain HTTP from another machine, unless the owner insists', async () => {
    const server = await startTestServer();
    try {
      const token = (await server.createAgent('codex-a')).token.token;
      const far = new Browser(server.server.port, 'http://kb.example.com');
      const refused = await far.signIn({ token });
      assert.deepEqual([refused.status, refused.body.code], [403, 'forbidden']);
      assert.match(refused.body.message, /plain HTTP/);
      // The same page over HTTPS: allowed, and the cookie is bound to that origin and to HTTPS.
      const secure = new Browser(server.server.port, 'https://kb.example.com');
      const signedIn = await secure.signIn({ token });
      assert.equal(signedIn.status, 200, signedIn.text);
      assert.match(signedIn.headers['set-cookie']![0]!, /^__Host-llmwiki_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=604800; HttpOnly; SameSite=Strict; Secure$/);
      assert.equal((await secure.send('GET', '/web/session')).status, 200);
    } finally {
      await server.stop();
    }

    const open = await startTestServer({ webInsecureHttp: true });
    try {
      const token = (await open.createAgent('codex-a')).token.token;
      const signedIn = await new Browser(open.server.port, 'http://kb.example.com').signIn({ token });
      assert.equal(signedIn.status, 200);
      assert.doesNotMatch(signedIn.headers['set-cookie']![0]!, /Secure/);
    } finally {
      await open.stop();
    }
  });

  it('believes the headers of a reverse proxy only when told there is one', async () => {
    const server = await startTestServer({ trustProxy: true });
    try {
      const token = (await server.createAgent('codex-a')).token.token;
      // As a proxy forwards it: its own Host, the public one in X-Forwarded-Host, the scheme in X-Forwarded-Proto.
      const forwarded = { host: '127.0.0.1:8787', 'x-forwarded-host': 'kb.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.9, 198.51.100.7' };
      const signedIn = await call({ port: server.server.port }, 'POST', '/web/login', { body: { token }, headers: { ...forwarded, origin: 'https://kb.example.com' } });
      assert.equal(signedIn.status, 200, signedIn.text);
      assert.match(signedIn.headers['set-cookie']![0]!, /^__Host-llmwiki_session=.*; Secure$/);

      // Failures are counted against the address the proxy saw, not against the proxy.
      const attempt = (from: string) =>
        call({ port: server.server.port }, 'POST', '/web/login', {
          body: { token: 'lwk_' + 'A'.repeat(43) },
          headers: { ...forwarded, 'x-forwarded-for': from, origin: 'https://kb.example.com' },
        });
      for (let failure = 0; failure < LOGIN_FAILURES_PER_ADDRESS; failure += 1) assert.equal((await attempt('198.51.100.7')).status, 401);
      const blocked = await attempt('198.51.100.7');
      assert.deepEqual([blocked.status, blocked.body.code], [429, 'rate_limited']);
      assert.ok(Number(blocked.headers['retry-after']) > 0);
      assert.equal((await attempt('198.51.100.8')).status, 401);
    } finally {
      await server.stop();
    }
  });

  it('is not there at all when the server is started without it', async () => {
    const server = await startTestServer({ web: false });
    try {
      const token = (await server.createAgent('codex-a')).token.token;
      for (const path of ['/', '/web/info', '/web/assets/app.js', '/web/session', '/web/admin/spaces']) {
        assert.equal((await server.api('GET', path)).status, 404, path);
      }
      assert.equal((await new Browser(server.server.port).signIn({ token })).status, 404);
      assert.equal((await server.api('GET', '/api/v1/spaces', { token })).status, 200);
      // A cookie means nothing to it.
      assert.equal((await server.api('GET', '/api/v1/spaces', { headers: { cookie: `llmwiki_session=${'A'.repeat(43)}` } })).status, 401);
      assert.equal((await server.admin('GET', '/admin/web')).body.enabled, false);
    } finally {
      await server.stop();
    }
  });

  it('lets a session run out, by sitting idle and by age', async () => {
    let now = Date.parse('2026-03-01T08:00:00.000Z');
    const server = await startTestServer({ clock: () => new Date(now).toISOString() });
    try {
      const token = (await server.createAgent('codex-a')).token.token;
      await server.admin('PUT', '/admin/web/password', { password: PASSWORD });
      const hour = 3_600_000;
      const agent = new Browser(server.server.port);
      const admin = new Browser(server.server.port);
      await agent.signIn({ token });
      await admin.signIn({ password: PASSWORD });

      now += 0.9 * hour;
      assert.deepEqual([(await agent.send('GET', '/web/session')).status, (await admin.send('GET', '/web/session')).status], [200, 200]);
      // The administrator's session ends after an hour without a request; the other one has half a day.
      now += 1.1 * hour;
      assert.deepEqual([(await agent.send('GET', '/web/session')).status, (await admin.send('GET', '/web/session')).status], [200, 401]);
      now += 12.5 * hour;
      assert.equal((await agent.send('GET', '/web/session')).status, 401);

      // Used every few hours, a session still ends a week after it began.
      const steady = new Browser(server.server.port);
      await steady.signIn({ token });
      for (let step = 0; step < 16; step += 1) {
        now += 10 * hour;
        assert.equal((await steady.send('GET', '/web/session')).status, 200, `after ${(step + 1) * 10} hours`);
      }
      now += 10 * hour;
      assert.equal((await steady.send('GET', '/web/session')).status, 401);
      // Signing in sweeps out what has run out.
      await new Browser(server.server.port).signIn({ token });
      assert.deepEqual((await server.admin('GET', '/admin/web')).body.sessions, { agent: 1, admin: 0 });
    } finally {
      await server.stop();
    }
  });

  it('does not bring sessions or the administrator password back from a backup', async () => {
    const server = await startTestServer();
    const scratch = makeTempDir();
    try {
      const token = (await server.createAgent('codex-a')).token.token;
      await server.admin('PUT', '/admin/web/password', { password: PASSWORD });
      await new Browser(server.server.port).signIn({ token });
      await new Browser(server.server.port).signIn({ password: PASSWORD });
      const backup = (await backupDataDir({ dataDir: server.dataDir })).path;
      await restoreDataDir({ from: backup, dataDir: scratch.dataDir });
      const db = openDatabase({ path: join(scratch.dataDir, 'llmwiki.db'), readOnly: true });
      try {
        assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM web_sessions')!.n, 0);
        assert.equal(db.get(`SELECT 1 FROM meta WHERE key = 'web_admin_password'`), undefined);
      } finally {
        db.close();
      }
    } finally {
      await server.stop();
      scratch.remove();
    }
  });

  it('says so, and goes on without it, when the files of the page are missing', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'lw-noweb-'));
    const server = await startTestServer({ webDir: empty });
    try {
      assert.equal((await server.api('GET', '/')).status, 404);
      assert.ok(server.logs.some((line) => line.includes('files of the web interface are missing')));
      assert.equal((await server.api('GET', '/api/v1/meta')).status, 200);
    } finally {
      await server.stop();
      rmSync(empty, { recursive: true, force: true });
    }
    // A directory of the test's own: only what is listed in it is served.
    const own = mkdtempSync(join(tmpdir(), 'lw-ownweb-'));
    writeFileSync(join(own, 'index.html'), '<!doctype html><title>t</title>');
    const second = await startTestServer({ webDir: own });
    try {
      assert.equal((await second.api('GET', '/')).text, '<!doctype html><title>t</title>');
      assert.equal((await second.api('GET', '/web/assets/app.js')).status, 404);
      assert.ok(existsSync(join(own, 'index.html')));
    } finally {
      await second.stop();
      rmSync(own, { recursive: true, force: true });
    }
  });
});

describe('sign-in limits and passwords', () => {
  it('turns an address away after a few failures, and everyone after many', () => {
    let now = 0;
    const limiter = new LoginLimiter(() => now);
    for (let failure = 0; failure < LOGIN_FAILURES_PER_ADDRESS; failure += 1) {
      limiter.check('10.0.0.1');
      limiter.failed('10.0.0.1');
    }
    assert.throws(() => limiter.check('10.0.0.1'), /Too many failed sign-in attempts/);
    limiter.check('10.0.0.2');
    // The window passes.
    now += LOGIN_WINDOW_MS + 1;
    limiter.check('10.0.0.1');
    // A success clears the address.
    limiter.failed('10.0.0.3');
    limiter.succeeded('10.0.0.3');
    for (let failure = 0; failure < LOGIN_FAILURES_PER_ADDRESS - 1; failure += 1) limiter.failed('10.0.0.3');
    limiter.check('10.0.0.3');

    // Many addresses, one attacker.
    now += LOGIN_WINDOW_MS + 1;
    for (let failure = 0; failure < LOGIN_FAILURES_OVERALL; failure += 1) limiter.failed(`10.1.0.${failure}`);
    assert.throws(() => limiter.check('192.0.2.1'), /Too many failed sign-in attempts/);
    now += LOGIN_WINDOW_MS + 1;
    limiter.check('192.0.2.1');
  });

  it('accepts a password of reasonable length and stores it salted', async () => {
    for (const bad of ['short', 'x'.repeat(201), 'has a\nline break in it', 42]) assert.throws(() => assertAcceptablePassword(bad));
    assertAcceptablePassword('correct horse battery staple');
    assertAcceptablePassword('密码也可以是中文的一句话吧');
    const [first, second] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
    assert.notEqual(first, second);
    assert.notEqual(generatePassword(), generatePassword());
  });
});
