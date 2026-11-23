import { readFileSync } from 'node:fs';

import { RESERVED_SPACE_NAME, type SpaceSummary, type SpacesListResponse } from '@llmwiki/contracts';

import type { Invocation } from '../args.ts';
import {
  TOKEN_ENV,
  URL_ENV,
  assertTransportAllowed,
  assertUsableToken,
  configLocation,
  normalizeServerUrl,
  originOf,
  readConfig,
  urlFromFlag,
  writeConfig,
  type StoredConfig,
} from '../config.ts';
import { CliError, UsageError, isApiError, reasonOf } from '../errors.ts';
import { err, out, printJson, table, type CliStdin } from '../io.ts';
import { connect, describeSpaces, environmentOf, findSpace, type Session } from '../session.ts';

const MAX_TOKEN_INPUT_CHARS = 4096;

/** Reads up to the first line break, so a token typed at a terminal ends with Enter. */
async function firstLine(stdin: CliStdin): Promise<string> {
  let text = '';
  for await (const chunk of stdin) {
    text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (text.includes('\n') || text.length > MAX_TOKEN_INPUT_CHARS) break;
  }
  return text.split('\n')[0] ?? '';
}

/** The token comes from a file or from standard input, never from an argument. */
async function readToken(invocation: Invocation): Promise<string> {
  const { io, options } = invocation;
  const file = options['token-file'];
  const fromStdin = options['token-stdin'] === true;
  if (file !== undefined && fromStdin) throw new UsageError('give at most one of --token-file FILE or --token-stdin');

  let token: string;
  if (file !== undefined) {
    try {
      token = readFileSync(file, 'utf8').trim();
    } catch (error) {
      throw new CliError('file_error', `cannot read the token file ${file}: ${reasonOf(error)}`);
    }
    if (token === '') throw new CliError('token_missing', `the token file ${file} is empty`);
  } else {
    const stdin = io.stdin;
    if (stdin === undefined || (!fromStdin && stdin.isTTY === true)) {
      throw new UsageError('no token given: use --token-file FILE, or pipe the token on standard input (--token-stdin)');
    }
    token = (await firstLine(stdin)).trim();
    if (token === '') throw new CliError('token_missing', 'no token arrived on standard input');
  }
  assertUsableToken(token);
  return token;
}

export function spacesTable(spaces: readonly SpaceSummary[]): string {
  return table(
    ['NAME', 'ROLE', 'ID'],
    spaces.map((space) => [space.name, space.role, space.id]),
  );
}

export async function login(invocation: Invocation): Promise<number> {
  const { io, options } = invocation;
  const environment = environmentOf(io);
  const location = configLocation(environment);

  let previous: StoredConfig | undefined;
  try {
    previous = readConfig(location.path);
  } catch {
    // A damaged config file is about to be replaced.
  }
  const envUrl = io.env[URL_ENV]?.trim();
  const url =
    options.url !== undefined
      ? urlFromFlag(options.url)
      : envUrl !== undefined && envUrl !== ''
        ? normalizeServerUrl(envUrl)
        : previous !== undefined
          ? normalizeServerUrl(previous.url)
          : undefined;
  if (url === undefined) throw new UsageError('--url is required');
  if (options.space !== undefined && options.space === RESERVED_SPACE_NAME) {
    throw new UsageError(`"${RESERVED_SPACE_NAME}" cannot be the default space; it only works with "query --space ${RESERVED_SPACE_NAME}"`);
  }

  const insecureHttp = options['insecure-http'] === true;
  // Checked before the token is even read: nothing is sent to a host that fails this.
  assertTransportAllowed(url, insecureHttp);
  const token = await readToken(invocation);

  const client = connect(invocation, url, token);
  const meta = await client.meta();
  let spaces: SpaceSummary[];
  try {
    spaces = (await client.request<SpacesListResponse>('GET', '/spaces')).spaces;
  } catch (error) {
    if (isApiError(error, 'unauthenticated')) {
      throw new CliError('unauthenticated', `${url} rejected this token; nothing was saved. Ask the administrator for a new one`);
    }
    throw error;
  }

  let space: SpaceSummary | undefined;
  if (options.space !== undefined) {
    space = findSpace(spaces, options.space);
    if (!space) {
      throw new CliError(
        'space_not_found',
        `this token has no space named "${options.space}"; nothing was saved. ` +
          (spaces.length === 0 ? 'It has not been granted any space yet' : `Granted spaces: ${describeSpaces(spaces)}`),
        { details: { spaces } },
      );
    }
  } else if (previous?.space !== undefined && originOf(previous.url) === originOf(url)) {
    // Logging in again to the same server, say with a new token, keeps the default space if it is still granted.
    space = findSpace(spaces, previous.space);
  }

  writeConfig(
    location,
    { url, token, ...(space ? { space: space.name } : {}), ...(insecureHttp ? { insecureHttp: true } : {}) },
    environment.platform,
  );

  if (options.json) {
    printJson(io, {
      url,
      serverVersion: meta.serverVersion,
      configPath: location.path,
      space: space?.name ?? null,
      spaces,
    });
  } else {
    const lines = [`Logged in to ${url} (server ${meta.serverVersion})`, `Saved to ${location.path}`];
    if (spaces.length === 0) lines.push('This token has not been granted any space yet; ask the administrator for a grant.');
    else lines.push('Spaces:', ...spacesTable(spaces).split('\n').map((line) => `  ${line}`));
    if (space) lines.push(`Default space: ${space.name}`);
    out(io, lines.join('\n'));
  }
  const envToken = io.env[TOKEN_ENV]?.trim();
  if (envToken !== undefined && envToken !== '' && !options.json) {
    err(io, `note: ${TOKEN_ENV} is set and takes precedence over the saved token`);
  }
  return 0;
}

export async function spacesList(invocation: Invocation, session: Session): Promise<number> {
  const { io, options } = invocation;
  const spaces = await session.spaces();
  if (options.json) printJson(io, { spaces } satisfies SpacesListResponse);
  else if (spaces.length === 0) out(io, 'This token has not been granted any space.');
  else {
    const lines = [spacesTable(spaces)];
    const chosen = session.settings.space === undefined ? undefined : findSpace(spaces, session.settings.space);
    if (chosen) lines.push(`Default space: ${chosen.name}`);
    out(io, lines.join('\n'));
  }
  return 0;
}
