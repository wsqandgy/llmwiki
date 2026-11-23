import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  assertTransportAllowed,
  configLocation,
  isLoopbackHost,
  normalizeServerUrl,
  readConfig,
  resolveSettings,
  writeConfig,
  type Environment,
} from '../src/config.ts';
import { CliError, UsageError } from '../src/errors.ts';
import { compareVersions } from '../src/version.ts';
import { TOKEN, makeSandbox, modeOf, type Sandbox } from './support.ts';

const POSIX_MODES = process.platform !== 'win32';

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error.code;
    throw error;
  }
  return 'no error';
}

describe('config file location', () => {
  const at = (platform: NodeJS.Platform, env: Record<string, string>, homeDir: string): string =>
    configLocation({ env, platform, homeDir }).path;

  it('follows XDG on POSIX systems', () => {
    assert.equal(at('linux', {}, '/home/codex-a'), '/home/codex-a/.config/llmwiki/config.json');
    assert.equal(at('darwin', { XDG_CONFIG_HOME: '/data/xdg' }, '/home/codex-a'), '/data/xdg/llmwiki/config.json');
    // A relative XDG_CONFIG_HOME is invalid by the specification.
    assert.equal(at('linux', { XDG_CONFIG_HOME: 'relative/dir' }, '/home/codex-a'), '/home/codex-a/.config/llmwiki/config.json');
    assert.equal(at('linux', { XDG_CONFIG_HOME: '' }, '/home/codex-a'), '/home/codex-a/.config/llmwiki/config.json');
  });

  it('uses %APPDATA% on Windows, with Windows separators', () => {
    assert.equal(
      at('win32', { APPDATA: 'C:\\Users\\codex-a\\AppData\\Roaming' }, 'C:\\Users\\codex-a'),
      'C:\\Users\\codex-a\\AppData\\Roaming\\llmwiki\\config.json',
    );
    assert.equal(at('win32', {}, 'C:\\Users\\codex-a'), 'C:\\Users\\codex-a\\AppData\\Roaming\\llmwiki\\config.json');
  });

  it('lets LLMWIKI_CONFIG override everything, and does not claim that directory', () => {
    const location = configLocation({
      env: { LLMWIKI_CONFIG: join('/srv', 'shared', 'llmwiki.json'), XDG_CONFIG_HOME: '/data/xdg', APPDATA: 'C:\\x' },
      platform: process.platform,
      homeDir: '/home/codex-a',
    });
    assert.match(location.path, /shared[\\/]llmwiki\.json$/);
    assert.equal(location.ownDirectory, false);
    assert.equal(configLocation({ env: {}, platform: 'linux', homeDir: '/home/codex-a' }).ownDirectory, true);
  });
});

describe('config file contents', () => {
  let sandbox: Sandbox;
  beforeEach(() => {
    sandbox = makeSandbox();
  });
  afterEach(() => sandbox.remove());

  it('saves the login with a private directory and file, and reads it back', () => {
    const path = sandbox.path('xdg', 'llmwiki', 'config.json');
    writeConfig({ path, ownDirectory: true }, { url: 'https://kb.example.com', token: TOKEN, space: 'manual' }, process.platform);

    assert.deepEqual(readConfig(path), { url: 'https://kb.example.com', token: TOKEN, space: 'manual' });
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { url: 'https://kb.example.com', token: TOKEN, space: 'manual' });
    if (POSIX_MODES) {
      assert.equal(modeOf(path), 0o600);
      assert.equal(modeOf(dirname(path)), 0o700);
    }
    assert.deepEqual(readdirSync(dirname(path)), ['config.json'], 'no temporary file is left behind');
  });

  it('tightens a config file and directory that were too open', { skip: !POSIX_MODES }, () => {
    const path = sandbox.path('xdg', 'llmwiki', 'config.json');
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    writeFileSync(path, '{}', { mode: 0o644 });
    chmodSync(dirname(path), 0o755);
    chmodSync(path, 0o644);

    writeConfig({ path, ownDirectory: true }, { url: 'https://kb.example.com', token: TOKEN, insecureHttp: true }, process.platform);
    assert.equal(modeOf(path), 0o600);
    assert.equal(modeOf(dirname(path)), 0o700);
    assert.equal(readConfig(path)?.insecureHttp, true);
  });

  it('leaves the mode of a directory it does not own alone', { skip: !POSIX_MODES }, () => {
    const dir = sandbox.path('shared');
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    writeConfig({ path: join(dir, 'llmwiki.json'), ownDirectory: false }, { url: 'https://kb.example.com', token: TOKEN }, process.platform);
    assert.equal(modeOf(dir), 0o755);
    assert.equal(modeOf(join(dir, 'llmwiki.json')), 0o600);
  });

  it('reports a missing file as no login and a damaged one as an error', () => {
    assert.equal(readConfig(sandbox.path('nowhere', 'config.json')), undefined);
    for (const content of ['{not json', '[]', '{"url": "https://kb.example.com"}', '{"url": 1, "token": "x"}']) {
      const path = sandbox.write('bad/config.json', content);
      assert.equal(codeOf(() => readConfig(path)), 'config_invalid', content);
    }
  });
});

describe('server URL', () => {
  it('is reduced to a canonical form', () => {
    assert.equal(normalizeServerUrl('https://kb.example.com/'), 'https://kb.example.com');
    assert.equal(normalizeServerUrl(' HTTPS://KB.example.com:8443 '), 'https://kb.example.com:8443');
    assert.equal(normalizeServerUrl('https://kb.example.com/wiki/'), 'https://kb.example.com/wiki');
    assert.equal(normalizeServerUrl('https://kb.example.com/api/v1'), 'https://kb.example.com');
    assert.equal(normalizeServerUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  });

  it('is rejected when it is not an http(s) address or carries extras', () => {
    for (const bad of ['kb.example.com', 'ftp://kb.example.com', 'https://', 'https://kb.example.com/?a=1', 'https://kb.example.com/#x']) {
      assert.equal(codeOf(() => normalizeServerUrl(bad)), 'invalid_url', bad);
    }
    try {
      normalizeServerUrl('https://codex-a:hunter2@kb.example.com');
      assert.fail('credentials in the URL must be rejected');
    } catch (error) {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, 'invalid_url');
      assert.doesNotMatch(error.message, /hunter2/);
    }
  });
});

describe('plain HTTP', () => {
  it('counts only this machine as loopback', () => {
    for (const url of ['http://localhost:8787', 'http://LOCALHOST', 'http://127.0.0.1:1', 'http://127.8.9.10', 'http://[::1]:8787', 'http://127.1']) {
      assert.equal(isLoopbackHost(new URL(url).hostname), true, url);
    }
    for (const url of ['http://kb.example.com', 'http://192.168.1.10', 'http://127.0.0.1.example.com', 'http://localhost.example.com', 'http://[::2]', 'http://0.0.0.0']) {
      assert.equal(isLoopbackHost(new URL(url).hostname), false, url);
    }
  });

  it('is refused for other hosts unless explicitly allowed, and the refusal says why', () => {
    assertTransportAllowed('https://kb.example.com', false);
    assertTransportAllowed('http://127.0.0.1:8787', false);
    assertTransportAllowed('http://[::1]:8787', false);
    assertTransportAllowed('http://kb.example.com', true);
    try {
      assertTransportAllowed('http://kb.example.com:8787/wiki', false);
      assert.fail('plain HTTP to another host must be refused');
    } catch (error) {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, 'insecure_http');
      assert.match(error.message, /http:\/\/kb\.example\.com:8787/);
      assert.match(error.message, /plain http/);
      assert.match(error.message, /could read it/);
      assert.match(error.message, /--insecure-http/);
    }
  });
});

describe('settings precedence', () => {
  let sandbox: Sandbox;
  let environment: (env?: Record<string, string>) => Environment;
  beforeEach(() => {
    sandbox = makeSandbox();
    environment = (env = {}) => ({ env: { ...sandbox.env, ...env }, platform: process.platform, homeDir: sandbox.home });
  });
  afterEach(() => sandbox.remove());

  it('takes everything from the config file when nothing else is given', () => {
    sandbox.saveLogin({ url: 'https://kb.example.com', token: TOKEN, space: 'manual' });
    assert.deepEqual(resolveSettings({}, environment()), {
      url: 'https://kb.example.com',
      token: TOKEN,
      space: 'manual',
      configPath: sandbox.configPath,
    });
  });

  it('puts the environment above the config file', () => {
    sandbox.saveLogin({ url: 'https://kb.example.com', token: TOKEN, space: 'manual' });
    const settings = resolveSettings(
      {},
      environment({ LLMWIKI_URL: 'https://other.example.com/', LLMWIKI_TOKEN: 'lwk_from-environment', LLMWIKI_SPACE: 'handbook' }),
    );
    assert.equal(settings.url, 'https://other.example.com');
    assert.equal(settings.token, 'lwk_from-environment');
    assert.equal(settings.space, 'handbook');

    // Each setting on its own: only the space comes from the environment here.
    const mixed = resolveSettings({}, environment({ LLMWIKI_SPACE: 'handbook', LLMWIKI_URL: '' }));
    assert.deepEqual([mixed.url, mixed.token, mixed.space], ['https://kb.example.com', TOKEN, 'handbook']);
  });

  it('puts flags above the environment', () => {
    sandbox.saveLogin({ url: 'https://kb.example.com', token: TOKEN, space: 'manual' });
    const settings = resolveSettings(
      { url: 'https://kb.example.com', space: 'archive' },
      environment({ LLMWIKI_URL: 'https://other.example.com', LLMWIKI_SPACE: 'handbook' }),
    );
    assert.equal(settings.url, 'https://kb.example.com');
    assert.equal(settings.space, 'archive');
    assert.equal(settings.token, TOKEN);
  });

  it('works from the environment alone, even next to a damaged config file', () => {
    const env = { LLMWIKI_URL: 'https://kb.example.com', LLMWIKI_TOKEN: 'lwk_from-environment' };
    assert.equal(resolveSettings({}, environment(env)).token, 'lwk_from-environment');
    sandbox.write('config/config.json', '{broken');
    assert.equal(resolveSettings({}, environment(env)).url, 'https://kb.example.com');
    assert.equal(codeOf(() => resolveSettings({}, environment({ LLMWIKI_URL: env.LLMWIKI_URL }))), 'config_invalid');
  });

  it('never sends the saved token to a server other than the one it was saved for', () => {
    sandbox.saveLogin({ url: 'https://kb.example.com', token: TOKEN, space: 'manual' });
    for (const attempt of [
      () => resolveSettings({ url: 'https://other.example.com' }, environment()),
      () => resolveSettings({}, environment({ LLMWIKI_URL: 'https://other.example.com' })),
      () => resolveSettings({ url: 'https://kb.example.com:8443' }, environment()),
    ]) {
      try {
        attempt();
        assert.fail('the saved token must stay with its server');
      } catch (error) {
        assert.ok(error instanceof CliError);
        assert.equal(error.code, 'token_missing');
        assert.ok(!error.message.includes(TOKEN));
      }
    }
    // A different path on the same server is still the same server; so is a token given for the other one.
    assert.equal(resolveSettings({ url: 'https://kb.example.com/wiki' }, environment()).token, TOKEN);
    const elsewhere = resolveSettings({ url: 'https://other.example.com' }, environment({ LLMWIKI_TOKEN: 'lwk_for-the-other' }));
    assert.equal(elsewhere.token, 'lwk_for-the-other');
    assert.equal(elsewhere.space, undefined, 'the saved default space belongs to the saved server');
  });

  it('refuses plain HTTP to another host unless it was accepted for that server', () => {
    sandbox.saveLogin({ url: 'http://kb.example.com', token: TOKEN });
    assert.equal(codeOf(() => resolveSettings({}, environment())), 'insecure_http');
    assert.equal(resolveSettings({ insecureHttp: true }, environment()).url, 'http://kb.example.com');

    sandbox.saveLogin({ url: 'http://kb.example.com', token: TOKEN, insecureHttp: true });
    assert.equal(resolveSettings({}, environment()).url, 'http://kb.example.com');
    // What was accepted for one server says nothing about another.
    const other = { LLMWIKI_URL: 'http://other.example.com', LLMWIKI_TOKEN: 'lwk_for-the-other' };
    assert.equal(codeOf(() => resolveSettings({}, environment(other))), 'insecure_http');

    sandbox.saveLogin({ url: 'http://127.0.0.1:8787', token: TOKEN });
    assert.equal(resolveSettings({}, environment()).url, 'http://127.0.0.1:8787');
  });

  it('explains what is missing', () => {
    assert.equal(codeOf(() => resolveSettings({}, environment())), 'config_missing');
    assert.equal(codeOf(() => resolveSettings({ url: 'https://kb.example.com' }, environment())), 'config_missing');
    assert.equal(codeOf(() => resolveSettings({}, environment({ LLMWIKI_URL: 'not a url', LLMWIKI_TOKEN: TOKEN }))), 'invalid_url');
    assert.throws(() => resolveSettings({ url: 'not a url' }, environment({ LLMWIKI_TOKEN: TOKEN })), UsageError);
    assert.equal(
      codeOf(() => resolveSettings({}, environment({ LLMWIKI_URL: 'https://kb.example.com', LLMWIKI_TOKEN: 'two words' }))),
      'token_invalid',
    );
    assert.ok(!existsSync(sandbox.configPath), 'resolving settings never creates a config file');
  });
});

describe('version comparison', () => {
  it('orders dotted versions numerically', () => {
    assert.ok(compareVersions('0.9.0', '0.10.0') < 0);
    assert.ok(compareVersions('1.0.0', '0.99.99') > 0);
    assert.equal(compareVersions('1.2', '1.2.0'), 0);
    assert.equal(compareVersions('v1.2.0-rc.1', '1.2.0'), 0);
    assert.ok(compareVersions('0.0.0', '0.0.1') < 0);
  });
});
