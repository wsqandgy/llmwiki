import { homedir } from 'node:os';

import { RESERVED_SPACE_NAME, type SpaceSummary, type SpacesListResponse } from '@llmwiki/contracts';

import type { Invocation } from './args.ts';
import { resolveSettings, type Environment, type Settings } from './config.ts';
import { CliError, UsageError } from './errors.ts';
import { createApiClient, type ApiClient } from './http.ts';
import { err, type CliIo } from './io.ts';
import { CLI_VERSION } from './version.ts';

export function environmentOf(io: CliIo): Environment {
  return { env: io.env, platform: io.platform ?? process.platform, homeDir: io.homeDir ?? homedir() };
}

/**
 * One command's connection to the server. Nothing is read or connected until the command
 * first uses it, so a mistake on the command line is reported before a missing login is.
 */
export interface Session {
  readonly settings: Settings;
  readonly client: ApiClient;
  /** The spaces this token is granted; fetched once. */
  spaces(): Promise<SpaceSummary[]>;
}

export function connect(invocation: Invocation, url: string, token: string): ApiClient {
  const { io, options } = invocation;
  const client = createApiClient({
    baseUrl: url,
    token,
    cliVersion: CLI_VERSION,
    sleep: io.sleep,
    // With --json, stderr carries nothing but the final error line.
    onRetry: options.json
      ? undefined
      : (failure, delayMs) => err(io, `retrying in ${delayMs / 1000} s: ${failure.message} (${failure.code})`),
  });
  invocation.cleanup.push(() => client.close());
  return client;
}

export function openSession(invocation: Invocation): Session {
  const { io, options } = invocation;
  let opened: { settings: Settings; client: ApiClient } | undefined;
  const open = (): { settings: Settings; client: ApiClient } => {
    if (opened === undefined) {
      const settings = resolveSettings(
        { url: options.url, space: options.space, insecureHttp: options['insecure-http'] },
        environmentOf(io),
      );
      opened = { settings, client: connect(invocation, settings.url, settings.token) };
    }
    return opened;
  };
  let listed: Promise<SpaceSummary[]> | undefined;
  return {
    get settings() {
      return open().settings;
    },
    get client() {
      return open().client;
    },
    spaces: () => (listed ??= open().client.request<SpacesListResponse>('GET', '/spaces').then((response) => response.spaces)),
  };
}

const SPACE_ID = /^s_[0-9a-z]{16}$/;

export function isSpaceId(value: string): boolean {
  return SPACE_ID.test(value);
}

/** The form the server stores and compares names in. */
export function foldName(name: string): string {
  return name.normalize('NFKC').trim().toLowerCase();
}

export function describeSpaces(spaces: readonly SpaceSummary[]): string {
  return spaces.map((space) => `${space.name} (${space.role})`).join(', ');
}

export function findSpace(spaces: readonly SpaceSummary[], choice: string): SpaceSummary | undefined {
  return isSpaceId(choice) ? spaces.find((space) => space.id === choice) : spaces.find((space) => space.name === foldName(choice));
}

export interface ResolvedSpace {
  id: string;
  /** Unknown when an id was given: ids are used as they are, without asking the server. */
  name: string | undefined;
}

/**
 * Picks the space a command works in: `--space`, else the configured default, else the only
 * space this token is granted.
 */
export async function resolveSpace(session: Session): Promise<ResolvedSpace> {
  const choice = session.settings.space;
  if (choice !== undefined && isSpaceId(choice)) return { id: choice, name: undefined };
  if (choice === RESERVED_SPACE_NAME) throw new UsageError(`"--space ${RESERVED_SPACE_NAME}" only works with "query"`);

  const spaces = await session.spaces();
  if (choice !== undefined) {
    const match = findSpace(spaces, choice);
    if (match) return { id: match.id, name: match.name };
    throw new CliError(
      'space_not_found',
      spaces.length === 0
        ? `this token has not been granted any space, so "${choice}" cannot be used; ask the administrator for a grant`
        : `this token has no space named "${choice}". Granted spaces: ${describeSpaces(spaces)}`,
      { details: { spaces } },
    );
  }
  const [only, ...others] = spaces;
  if (only === undefined) {
    throw new CliError('space_required', 'this token has not been granted any space; ask the administrator for a grant');
  }
  if (others.length > 0) {
    throw new CliError('space_required', `several spaces are available; choose one with --space. Granted spaces: ${describeSpaces(spaces)}`, {
      details: { spaces },
    });
  }
  return { id: only.id, name: only.name };
}

/** Name of a space for display, looked up when only its id is known. */
export async function spaceName(session: Session, space: ResolvedSpace): Promise<string | undefined> {
  if (space.name !== undefined) return space.name;
  return (await session.spaces()).find((entry) => entry.id === space.id)?.name;
}

export function spacePath(spaceId: string): string {
  return `/spaces/${encodeURIComponent(spaceId)}`;
}
