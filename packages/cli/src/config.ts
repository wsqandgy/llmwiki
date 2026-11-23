import { chmodSync, closeSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, posix, resolve, win32 } from 'node:path';

import { API_PREFIX } from '@llmwiki/contracts';

import { CliError, UsageError, errnoOf, reasonOf } from './errors.ts';

export const CONFIG_ENV = 'LLMWIKI_CONFIG';
export const URL_ENV = 'LLMWIKI_URL';
export const TOKEN_ENV = 'LLMWIKI_TOKEN';
export const SPACE_ENV = 'LLMWIKI_SPACE';

export interface Environment {
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  homeDir: string;
}

/** Contents of the config file. */
export interface StoredConfig {
  url: string;
  token: string;
  /** Default space: a name or an id. */
  space?: string;
  /** The user accepted plain http:// to this server when logging in. */
  insecureHttp?: boolean;
}

export interface ConfigLocation {
  path: string;
  /** True for the default location, whose directory belongs to this tool alone. */
  ownDirectory: boolean;
}

/** An unset variable and an empty one mean the same thing. */
function setting(env: Environment['env'], name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

export function configLocation(environment: Environment): ConfigLocation {
  const { env, platform, homeDir } = environment;
  const explicit = setting(env, CONFIG_ENV);
  if (explicit !== undefined) return { path: resolve(explicit), ownDirectory: false };

  if (platform === 'win32') {
    const appData = setting(env, 'APPDATA');
    const base = appData !== undefined && win32.isAbsolute(appData) ? appData : win32.join(homeDir, 'AppData', 'Roaming');
    return { path: win32.join(base, 'llmwiki', 'config.json'), ownDirectory: true };
  }
  // The XDG specification says a relative XDG_CONFIG_HOME is invalid and must be ignored.
  const xdg = setting(env, 'XDG_CONFIG_HOME');
  const base = xdg !== undefined && posix.isAbsolute(xdg) ? xdg : posix.join(homeDir, '.config');
  return { path: posix.join(base, 'llmwiki', 'config.json'), ownDirectory: true };
}

/** The saved login, or undefined when there is none. */
export function readConfig(path: string): StoredConfig | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw new CliError('config_invalid', `cannot read the config file ${path}: ${reasonOf(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const config = parsed as Partial<Record<keyof StoredConfig, unknown>> | null | undefined;
  if (
    typeof config !== 'object' ||
    config === null ||
    typeof config.url !== 'string' ||
    typeof config.token !== 'string' ||
    (config.space !== undefined && typeof config.space !== 'string') ||
    (config.insecureHttp !== undefined && typeof config.insecureHttp !== 'boolean')
  ) {
    throw new CliError('config_invalid', `${path} is not a valid config file; run "llmwiki login" again to replace it`);
  }
  return {
    url: config.url,
    token: config.token,
    ...(config.space === undefined ? {} : { space: config.space }),
    ...(config.insecureHttp === undefined ? {} : { insecureHttp: config.insecureHttp }),
  };
}

/** Windows has no POSIX modes; there the file is protected by the profile directory's ACL. */
function restrict(platform: NodeJS.Platform, apply: () => void): void {
  try {
    apply();
  } catch (error) {
    if (platform !== 'win32') throw error;
  }
}

/** Saves the login: directory 0700, file 0600, replaced atomically. */
export function writeConfig(location: ConfigLocation, config: StoredConfig, platform: NodeJS.Platform): void {
  const dir = dirname(location.path);
  const temp = `${location.path}.${process.pid}.tmp`;
  try {
    const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A directory the user chose through LLMWIKI_CONFIG may hold other things: leave its mode alone.
    if (created !== undefined || location.ownDirectory) restrict(platform, () => chmodSync(dir, 0o700));

    rmSync(temp, { force: true });
    const fd = openSync(temp, 'wx', 0o600);
    try {
      // The mode given to open() is narrowed by the umask but never widened; make it exact.
      restrict(platform, () => fchmodSync(fd, 0o600));
      writeSync(fd, `${JSON.stringify(config, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, location.path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw new CliError('file_error', `cannot save the config file ${location.path}: ${reasonOf(error)}`);
  }
}

/** Checks a server URL and returns its canonical form: origin plus an optional path prefix, no trailing slash. */
export function normalizeServerUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new CliError('invalid_url', 'the server URL is not valid; expected something like https://kb.example.com');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CliError('invalid_url', `the server URL must start with https:// or http://, not ${url.protocol}//`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new CliError('invalid_url', 'the server URL must not contain a user name or password');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new CliError('invalid_url', 'the server URL must not contain a query string or a fragment');
  }
  let path = url.pathname.replace(/\/+$/, '');
  // Tolerate a pasted API address.
  if (path.endsWith(API_PREFIX)) path = path.slice(0, -API_PREFIX.length);
  return `${url.origin}${path}`;
}

/** `hostname` as `URL` reports it: lower case, IPv4 in dotted form, IPv6 in brackets. */
export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/** A bearer token over plain HTTP can be read by anyone on the network path. */
export function assertTransportAllowed(url: string, insecureHttp: boolean): void {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || isLoopbackHost(parsed.hostname) || insecureHttp) return;
  throw new CliError(
    'insecure_http',
    `refusing to send the access token to ${parsed.origin} over plain http://: anyone on the network path could read it. ` +
      'Use an https:// URL, or pass --insecure-http if you accept that risk on this network',
  );
}

export function assertUsableToken(token: string): void {
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new CliError('token_invalid', 'the access token must be a single line of visible ASCII characters without spaces');
  }
}

export function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

export interface SettingFlags {
  url?: string | undefined;
  space?: string | undefined;
  insecureHttp?: boolean | undefined;
}

export interface Settings {
  url: string;
  token: string;
  /** The chosen or default space as given: a name, an id, or `all`. */
  space: string | undefined;
  configPath: string;
}

export function urlFromFlag(value: string): string {
  try {
    return normalizeServerUrl(value);
  } catch (error) {
    if (error instanceof CliError) throw new UsageError(`--url: ${error.message}`);
    throw error;
  }
}

/** Flags win over the environment, and the environment wins over the config file. */
export function resolveSettings(flags: SettingFlags, environment: Environment): Settings {
  const { env } = environment;
  const location = configLocation(environment);
  const explicitUrl = flags.url ?? setting(env, URL_ENV);
  let stored: StoredConfig | undefined;
  try {
    stored = readConfig(location.path);
  } catch (error) {
    // A broken config file only matters when something has to come from it.
    if (explicitUrl === undefined || setting(env, TOKEN_ENV) === undefined) throw error;
  }

  const urlInput = explicitUrl ?? stored?.url;
  if (urlInput === undefined) {
    throw new CliError(
      'config_missing',
      `no server is configured: run "llmwiki login --url URL --token-file FILE", or set ${URL_ENV} and ${TOKEN_ENV}`,
    );
  }
  const url = flags.url === undefined ? normalizeServerUrl(urlInput) : urlFromFlag(flags.url);

  // What was saved at login belongs to that server. A URL from a flag or the environment that
  // points elsewhere must not receive the saved token: a command line can come from text the
  // agent read, and a redirected token is a leaked one.
  const saved = stored !== undefined && originOf(stored.url) === originOf(url) ? stored : undefined;

  const token = setting(env, TOKEN_ENV) ?? saved?.token;
  if (token === undefined) {
    if (stored !== undefined) {
      throw new CliError(
        'token_missing',
        `the saved token belongs to ${originOf(stored.url) ?? 'another server'} and is not sent to ${url}; ` +
          `set ${TOKEN_ENV} for that server, or run "llmwiki login --url ${url}"`,
      );
    }
    throw new CliError('config_missing', `no access token is configured: run "llmwiki login", or set ${TOKEN_ENV}`);
  }
  assertUsableToken(token);
  assertTransportAllowed(url, flags.insecureHttp === true || saved?.insecureHttp === true);

  return {
    url,
    token,
    space: flags.space ?? setting(env, SPACE_ENV) ?? saved?.space,
    configPath: location.path,
  };
}
