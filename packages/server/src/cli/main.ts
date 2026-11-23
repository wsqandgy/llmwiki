import { closeSync, fchmodSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { parseArgs } from 'node:util';

import {
  ADMIN_PREFIX,
  RETRYABLE_CODES,
  type AdminAgent,
  type AdminAgentsListResponse,
  type AdminAuditResponse,
  type AdminClearWebPasswordResponse,
  type AdminCreateAgentRequest,
  type AdminCreateAgentResponse,
  type AdminIssuedToken,
  type AdminPurgedRevisions,
  type AdminRawArchiveResponse,
  type AdminRawPurgeResponse,
  type AdminRawRef,
  type AdminRawRestoreResponse,
  type AdminReplaceRulesRequest,
  type AdminRulesResponse,
  type AdminWikiRef,
  type AdminWikiStateResponse,
  type AdminRevokeTokensRequest,
  type AdminRevokeTokensResponse,
  type AdminRevokeWebSessionsRequest,
  type AdminRevokeWebSessionsResponse,
  type AdminSetGrantRequest,
  type AdminSetWebPasswordRequest,
  type AdminSetWebPasswordResponse,
  type AdminSpace,
  type AdminSpaceStatsResponse,
  type AdminSpacesListResponse,
  type AdminTagChangeResponse,
  type AdminTagDeleteRequest,
  type AdminTagRenameRequest,
  type AdminUpdateSpaceRequest,
  type AdminWebStatus,
  type AdminWithdrawnResponse,
  type ErrorCode,
  type SpaceRole,
  type TagListResponse,
} from '@llmwiki/contracts';

import { createAdminClient, type AdminClient } from '../admin/client.ts';
import type { RestoreReport } from '../backup/service.ts';
import { DATA_DIR_ENV, DEFAULT_HOST, DEFAULT_PORT, dataLayout } from '../config.ts';
import { OperatorError } from '../operator-error.ts';
import { SERVER_VERSION } from '../version.ts';

export interface CliIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  env: Readonly<Record<string, string | undefined>>;
  /** Stops a foreground `start` the way SIGTERM would. For tests that run it in-process. */
  shutdown?: AbortSignal;
  /** How this program was started: the Node binary and the script. Defaults to the running process. */
  program?: { node: string; script: string };
  /** Where `--password-stdin` reads from. Defaults to the standard input of the process. */
  stdin?: AsyncIterable<Buffer | string>;
}

const USAGE = `Usage: llmwiki-server <command> [options]

Server
  init                               Create or upgrade the data directory
  start [--host H] [--port N] [--rate-limit N] [--log-queries]
        [--no-web] [--trust-proxy] [--web-insecure-http]
                                     Run the server in the foreground; --rate-limit is
                                     requests per minute per token (0 = unlimited);
                                     --log-queries writes what is asked into the log;
                                     --no-web leaves the web interface off; --trust-proxy
                                     when a reverse proxy sits in front of the server;
                                     --web-insecure-http lets people sign in to the web
                                     interface over plain HTTP from other machines
  reindex                            Rebuild the search index from the stored content;
                                     the server must be stopped
  backup [--out FILE]                Write a checked copy of the database, also while the
                                     server runs. Default: backups/ in the data directory
  restore --from BACKUP [--previous OLD_DIR]
                                     Build the directory given by --data, which must be new
                                     or empty, from a backup. Every access token is revoked.
                                     With --previous, what was purged or un-granted in the
                                     old directory after the backup is taken away again
  systemd-unit [--user NAME] [--host H] [--port N] [options of start]
                                     Print a unit file for this installation; installs nothing.
                                     Options of start, such as --trust-proxy, go into the unit

Administration (talks to the running server through its admin socket)
  admin space create NAME [--quota BYTES]
  admin space list
  admin space rename OLD NEW
  admin agent create NAME [--owner NOTE] [--space S --role read|write] [--token-file PATH]
  admin agent list
  admin agent show NAME
  admin token issue AGENT [--token-file PATH]
  admin token revoke AGENT (--credential ID | --all)
  admin grant set AGENT --space S --role read|write|none
  admin raw archive --space S (--id RAW_ID | --path PATH)
  admin raw restore --space S (--id RAW_ID | --path PATH)
  admin raw purge --space S (--id RAW_ID | --path PATH) [--with-entries] --yes
                                     Erase a source for good: every version, its title and
                                     path. --with-entries also erases the wiki revisions
                                     written from it. Cannot be undone.
  admin wiki archive --space S (--id WIKI_ID | --slug SLUG)
  admin wiki restore --space S (--id WIKI_ID | --slug SLUG)
  admin wiki purge-revisions --space S (--id WIKI_ID | --slug SLUG) (--revs N[,N...] | --all) --yes
                                     Erase the text of revisions for good. Erasing the
                                     current one retires the entry and replaces its slug.
  admin tag list --space S
  admin tag rename OLD NEW --space S  Rename a tag on every entry and source, "OLD/..." along
                                     with it; merges into NEW where NEW is already in use
  admin tag delete TAG --space S --yes
                                     Take a tag, and everything under it, off every entry and source
  admin withdrawn --space S          List archived sources and hidden or archived entries
  admin audit [--space S] [--limit N]
                                     Show the most recent audit events
  admin web status
  admin web password [--password-file PATH | --password-stdin]
                                     Set the administrator password of the web interface.
                                     Without --password-stdin a password is generated, and
                                     printed once or written to PATH. Until this is done
                                     nobody can sign in as administrator over the network
  admin web disable                  Remove the administrator password and end its sessions
  admin web logout [--kind agent|admin|all]
                                     End web sessions; default: all
  admin rules show [--out FILE]
  admin rules set --rules-version V --file RULES.md [--config CONFIG.json]
  admin rules reset [--lang zh|en]   Back to the built-in rules, in Chinese or English
  admin stats --space S [--days N]

Options
  --data DIR    Data directory; required unless ${DATA_DIR_ENV} is set
  --json        Admin commands: print the raw JSON response
  -h, --help    Show this help
  --version     Show the server version
`;

const OPTIONS = {
  data: { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  'rate-limit': { type: 'string' },
  quota: { type: 'string' },
  owner: { type: 'string' },
  space: { type: 'string' },
  role: { type: 'string' },
  'token-file': { type: 'string' },
  credential: { type: 'string' },
  all: { type: 'boolean' },
  id: { type: 'string' },
  path: { type: 'string' },
  slug: { type: 'string' },
  revs: { type: 'string' },
  'with-entries': { type: 'boolean' },
  yes: { type: 'boolean' },
  file: { type: 'string' },
  config: { type: 'string' },
  out: { type: 'string' },
  from: { type: 'string' },
  previous: { type: 'string' },
  user: { type: 'string' },
  'log-queries': { type: 'boolean' },
  'no-web': { type: 'boolean' },
  'trust-proxy': { type: 'boolean' },
  'web-insecure-http': { type: 'boolean' },
  'password-file': { type: 'string' },
  'password-stdin': { type: 'boolean' },
  kind: { type: 'string' },
  limit: { type: 'string' },
  'rules-version': { type: 'string' },
  lang: { type: 'string' },
  days: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
} as const;

type OptionName = keyof typeof OPTIONS;
type OptionValues = { [K in OptionName]?: (typeof OPTIONS)[K]['type'] extends 'boolean' ? boolean : string };

/** Wrong invocation, as opposed to an operation that was attempted and failed. Exits with 2. */
class UsageError extends Error {}

interface Invocation {
  /** Positional arguments after the command words, already checked for count. */
  args: readonly string[];
  options: OptionValues;
  io: CliIo;
}

interface CommandSpec {
  path: readonly string[];
  args: readonly string[];
  options: readonly OptionName[];
  run(invocation: Invocation): Promise<number>;
}

// ---- Helpers ----

function out(io: CliIo, text: string): void {
  io.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

function err(io: CliIo, text: string): void {
  io.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
}

function printJson(io: CliIo, value: unknown): void {
  out(io, JSON.stringify(value, null, 2));
}

function requireDataDir(invocation: Invocation): string {
  const dataDir = invocation.options.data ?? invocation.io.env[DATA_DIR_ENV];
  if (dataDir === undefined || dataDir === '') {
    throw new UsageError(`a data directory is required: pass --data DIR or set ${DATA_DIR_ENV}`);
  }
  return dataDir;
}

function adminClient(invocation: Invocation): AdminClient {
  const layout = dataLayout(requireDataDir(invocation));
  return createAdminClient(layout.adminSocketPath, layout.dataDir);
}

function parseCount(value: string, flag: string, max: number = Number.MAX_SAFE_INTEGER): number {
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new UsageError(`${flag} must be a whole number${max === Number.MAX_SAFE_INTEGER ? '' : ` up to ${max}`}`);
  }
  return parsed;
}

function parseRole<T extends string>(value: string | undefined, allowed: readonly T[]): T {
  if (value === undefined || !allowed.includes(value as T)) {
    throw new UsageError(`--role must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function segment(ref: string): string {
  return encodeURIComponent(ref);
}

function formatBytes(value: number | null): string {
  return value === null ? 'unlimited' : String(value);
}

function table(headers: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => (row[index] ?? '').length)));
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join('  ')
      .trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

function describeAgent(agent: AdminAgent): string {
  const lines = [
    `Name:     ${agent.name}`,
    `Id:       ${agent.id}`,
    `Owner:    ${agent.ownerNote === '' ? '-' : agent.ownerNote}`,
    `Quota:    ${formatBytes(agent.quotaBytes)}`,
    `Used:     ${agent.usedBytes}`,
    `Created:  ${agent.createdAt}`,
    'Grants:',
    ...(agent.grants.length === 0 ? ['  (none)'] : agent.grants.map((grant) => `  ${grant.spaceName}  ${grant.role}`)),
    'Credentials:',
    ...(agent.credentials.length === 0
      ? ['  (none)']
      : agent.credentials.map(
          (credential) =>
            `  ${credential.id}  ${credential.revokedAt === null ? 'active' : `revoked ${credential.revokedAt}`}` +
            `  created ${credential.createdAt}  last used ${credential.lastUsedAt ?? 'never'}`,
        )),
  ];
  return lines.join('\n');
}

function requireSpace(invocation: Invocation): string {
  const space = invocation.options.space;
  if (space === undefined || space === '') throw new UsageError('--space is required');
  return space;
}

function rawRef(invocation: Invocation): AdminRawRef {
  const { id, path } = invocation.options;
  if ((id === undefined) === (path === undefined)) throw new UsageError('give exactly one of --id RAW_ID or --path PATH');
  return id === undefined ? { path: path! } : { rawId: id };
}

function wikiRef(invocation: Invocation): AdminWikiRef {
  const { id, slug } = invocation.options;
  if ((id === undefined) === (slug === undefined)) throw new UsageError('give exactly one of --id WIKI_ID or --slug SLUG');
  return id === undefined ? { slug: slug! } : { wikiId: id };
}

/** Purging cannot be undone, so it never happens because a command was recalled from history by mistake. */
function requireYes(invocation: Invocation, what: string): void {
  if (invocation.options.yes !== true) throw new UsageError(`${what} and cannot be undone. Add --yes to go ahead.`);
}

const PURGE_LIMITS =
  'Not reached by a purge: backups made earlier, and copies agents have already fetched. Remove old backups, and tell the people concerned.';

function describePurged(wiki: AdminPurgedRevisions): string {
  if (wiki.revs.length === 0) return `Entry ${wiki.wikiId}: nothing left to erase in the revisions named`;
  const erased = `Entry ${wiki.wikiId}: erased revision${wiki.revs.length === 1 ? '' : 's'} ${wiki.revs.join(',')}`;
  return wiki.retired ? `${erased}; the entry is retired and its slug is now ${wiki.slug}` : `${erased}; the entry keeps its slug ${wiki.slug} and is ${wiki.status}`;
}

function readInputFile(path: string, what: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new OperatorError('input_file', `Cannot read the ${what} ${path}: ${reason}`);
  }
}

function describeStats(stats: AdminSpaceStatsResponse): string {
  const { storage } = stats;
  const lines = [
    `Space:          ${stats.space.name} (${stats.space.id})`,
    `Sources:        ${storage.raws.active} active, ${storage.raws.archived} archived, ${storage.raws.purged} purged; ${storage.rawVersions} versions`,
    `Wiki entries:   ${storage.wikis.active} active, ${storage.wikis.hidden} hidden, ${storage.wikis.archived} archived; ${storage.wikiVersions} revisions`,
    `Content bytes:  ${storage.contentBytes} of ${formatBytes(storage.quotaBytes)}`,
    'Queries:',
  ];
  if (stats.queries.length === 0) lines.push('  (none in this period)');
  else {
    lines.push(
      table(
        ['DAY', 'AGENT', 'QUERIES', 'NO RESULT', 'AVG MS', 'MAX MS'],
        stats.queries.map((row) => [
          row.day,
          row.agentName ?? row.agentId,
          String(row.queries),
          String(row.misses),
          String(row.averageMs),
          String(row.maxMs),
        ]),
      )
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n'),
    );
  }
  return lines.join('\n');
}

interface TokenFile {
  path: string;
  save(token: string): void;
  discard(): void;
}

/**
 * Claims the token file before the token exists, so that "the file is already there" is
 * discovered while nothing has been issued yet.
 */
function openTokenFile(path: string, what = 'token'): TokenFile {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'EEXIST') {
      throw new OperatorError('token_file', `${path} already exists and will not be overwritten. Nothing was changed.`);
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new OperatorError('token_file', `Cannot create the ${what} file ${path}: ${reason}. Nothing was changed.`);
  }
  return {
    path,
    save(token) {
      try {
        // The mode given to open() is narrowed by the umask but never widened; make it exact.
        fchmodSync(fd, 0o600);
        writeSync(fd, `${token}\n`);
      } finally {
        closeSync(fd);
      }
    },
    discard() {
      closeSync(fd);
      rmSync(path, { force: true });
    },
  };
}

/**
 * Runs a token-issuing request and hands the plaintext over exactly once: into the token
 * file when one was asked for, otherwise onto stdout with nothing else on that stream.
 */
async function issueAndDeliver<R>(
  invocation: Invocation,
  send: () => Promise<R>,
  pick: (response: R) => AdminIssuedToken,
  summary: (response: R) => string[],
  redact: (response: R) => unknown,
): Promise<number> {
  const { io, options } = invocation;
  const file = options['token-file'] === undefined ? undefined : openTokenFile(options['token-file']);
  let response: R;
  try {
    response = await send();
  } catch (error) {
    file?.discard();
    throw error;
  }
  const issued = pick(response);

  if (file) {
    try {
      file.save(issued.token);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new OperatorError(
        'token_file',
        `Credential ${issued.credentialId} was issued, but its token could not be written to ${file.path}: ${reason}. Revoke that credential and issue a new token.`,
      );
    }
    if (options.json) printJson(io, { ...(redact(response) as object), tokenFile: file.path });
    else out(io, [...summary(response), `Token written to ${file.path}`].join('\n'));
    return 0;
  }

  if (options.json) printJson(io, response);
  else {
    err(io, summary(response).join('\n'));
    out(io, issued.token);
  }
  err(io, 'This token will not be shown again. Store it now.');
  return 0;
}

function waitForShutdown(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const stop = (): void => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      signal?.removeEventListener('abort', stop);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

/** One argument of an `ExecStart=` line: quoted when it holds anything systemd would split or expand. */
function unitArgument(value: string): string {
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(value)) return value;
  return `"${value.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

function systemdUnit(unit: { node: string; script: string; dataDir: string; user: string; host: string; port: number; startOptions: readonly string[] }): string {
  const command = [unit.node, unit.script, 'start', '--data', unit.dataDir, '--host', unit.host, '--port', String(unit.port), ...unit.startOptions];
  return [
    '# Unit file for the LLMWiki server, printed by "llmwiki-server systemd-unit".',
    '# Nothing was installed. To use it:',
    `#   1. create the account and the data directory:  useradd --system --home-dir ${unit.dataDir} ${unit.user}`,
    `#      and run "llmwiki-server init --data ${unit.dataDir}" as that account`,
    '#   2. save this text as /etc/systemd/system/llmwiki.service',
    '#   3. systemctl daemon-reload && systemctl enable --now llmwiki',
    '# Admin commands talk to the server through a socket in the data directory, so run',
    `# them as the same account:  sudo -u ${unit.user} llmwiki-server admin space list --data ${unit.dataDir}`,
    '',
    '[Unit]',
    'Description=LLMWiki server',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${unit.user}`,
    `ExecStart=${command.map(unitArgument).join(' ')}`,
    'Restart=on-failure',
    'RestartSec=2',
    '# The data directory and everything in it is readable by this account only.',
    'UMask=0077',
    'NoNewPrivileges=true',
    'PrivateTmp=true',
    'ProtectSystem=full',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ].join('\n');
}

function describeRestore(report: RestoreReport, previous: string | undefined): string {
  const lines = [
    `Restored into ${report.dataDir} (schema version ${report.schemaVersion}` +
      `${report.migrated.length === 0 ? '' : `, upgraded through ${report.migrated.join(', ')}`}).`,
    `Revoked ${report.revokedTokens} access token${report.revokedTokens === 1 ? '' : 's'}: no token from the backup works.`,
  ];
  const replayed = report.replayed;
  if (replayed !== null) {
    lines.push(
      `Taken away again, as in ${previous}: ${replayed.purgedSources} purged source${replayed.purgedSources === 1 ? '' : 's'}, ` +
        `${replayed.purgedRevisions} purged wiki revision${replayed.purgedRevisions === 1 ? '' : 's'}, ` +
        `${replayed.grants.length} grant${replayed.grants.length === 1 ? '' : 's'} reduced.`,
    );
    for (const grant of replayed.grants) lines.push(`  ${grant.agent} on ${grant.space}: ${grant.from} -> ${grant.to}`);
    if (replayed.archivedSources.length + replayed.archivedEntries.length > 0) {
      lines.push('Archived there after the backup, active again here. Archive them again if that still holds:');
      if (replayed.archivedSources.length > 0) lines.push(`  sources: ${replayed.archivedSources.join(', ')}`);
      if (replayed.archivedEntries.length > 0) lines.push(`  entries: ${replayed.archivedEntries.join(', ')}`);
    }
    lines.push('Grants added, and anything else changed, after the backup is not restored.');
  } else {
    lines.push(
      'No --previous directory was given. Whatever was purged, archived or un-granted after the backup is back.',
      'Review every space before handing out tokens:',
    );
    if (report.spaces.length === 0) lines.push('  (no spaces)');
    else lines.push(...table(['SPACE', 'SOURCES', 'ENTRIES'], report.spaces.map((space) => [space.name, String(space.sources), String(space.entries)])).split('\n').map((line) => `  ${line}`));
  }
  lines.push('Access as it stands in the restored copy:');
  if (report.grants.length === 0) lines.push('  (no grants)');
  else lines.push(...table(['AGENT', 'SPACE', 'ROLE'], report.grants.map((grant) => [grant.agent, grant.space, grant.role])).split('\n').map((line) => `  ${line}`));
  if (report.reindexed) lines.push('The search index was rebuilt.');
  lines.push(
    `Next: start the server on ${report.dataDir}, check it, then issue new tokens with "llmwiki-server admin token issue AGENT".`,
    'The backup file and the old directory were not changed. Keep the old directory until the new one is checked.',
  );
  return lines.join('\n');
}

// ---- Commands ----

const COMMANDS: readonly CommandSpec[] = [
  {
    path: ['init'],
    args: [],
    options: [],
    async run(invocation) {
      const dataDir = requireDataDir(invocation);
      // Loaded here so that admin commands never load the database driver at all.
      const { initDataDir } = await import('../server.ts');
      const report = await initDataDir({ dataDir });
      if (report.created) {
        out(invocation.io, `Initialised ${report.dataDir} (schema version ${report.schemaVersion})`);
      } else if (report.migrated.length > 0) {
        out(invocation.io, `Upgraded ${report.dataDir} to schema version ${report.schemaVersion}`);
        if (report.backupPath !== null) out(invocation.io, `Backup of the previous database: ${report.backupPath}`);
      } else {
        out(invocation.io, `${report.dataDir} is up to date (schema version ${report.schemaVersion})`);
      }
      return 0;
    },
  },
  {
    path: ['reindex'],
    args: [],
    options: [],
    async run(invocation) {
      const dataDir = requireDataDir(invocation);
      const { reindexDataDir } = await import('../server.ts');
      const report = await reindexDataDir({ dataDir });
      out(
        invocation.io,
        `Rebuilt the search index: ${report.raws} sources, ${report.wikis} wiki entries` +
          `${report.hiddenWikis === 0 ? '' : ` (and the names of ${report.hiddenWikis} hidden)`}, tokenizer ${report.tokenizerVersion}`,
      );
      return 0;
    },
  },
  {
    path: ['backup'],
    args: [],
    options: ['out', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const dataDir = requireDataDir(invocation);
      const { backupDataDir } = await import('../backup/service.ts');
      const report = await backupDataDir({ dataDir, ...(options.out === undefined ? {} : { out: options.out }) });
      if (options.json) printJson(io, report);
      else {
        out(io, `Backup written: ${report.path} (${report.bytes} bytes, schema version ${report.schemaVersion})`);
        out(io, 'It holds every document and every token digest as of now: keep it as safe as the data directory.');
        out(io, 'What is purged from now on stays in this file. Delete it when a purge must also cover the past.');
      }
      return 0;
    },
  },
  {
    path: ['restore'],
    args: [],
    options: ['from', 'previous', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const dataDir = requireDataDir(invocation);
      if (options.from === undefined) throw new UsageError('--from BACKUP is required');
      const { restoreDataDir } = await import('../backup/service.ts');
      const report = await restoreDataDir({
        from: options.from,
        dataDir,
        ...(options.previous === undefined ? {} : { previousDir: options.previous }),
      });
      if (options.json) printJson(io, report);
      else out(io, describeRestore(report, options.previous));
      return 0;
    },
  },
  {
    path: ['systemd-unit'],
    args: [],
    options: ['user', 'host', 'port', 'rate-limit', 'log-queries', 'no-web', 'trust-proxy', 'web-insecure-http'],
    async run(invocation) {
      const { io, options } = invocation;
      const layout = dataLayout(requireDataDir(invocation));
      const port = options.port === undefined ? DEFAULT_PORT : parseCount(options.port, '--port', 65535);
      // Whatever else `start` is to be run with goes into the unit as it was given.
      const startOptions = [
        ...(options['rate-limit'] === undefined ? [] : ['--rate-limit', String(parseCount(options['rate-limit'], '--rate-limit', 1_000_000))]),
        ...(['log-queries', 'no-web', 'trust-proxy', 'web-insecure-http'] as const).flatMap((name) => (options[name] === true ? [`--${name}`] : [])),
      ];
      const user = options.user ?? 'llmwiki';
      if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new UsageError('--user must be a system account name');
      const host = options.host ?? DEFAULT_HOST;
      if (/\s/.test(host)) throw new UsageError('--host must not contain spaces');
      const program = io.program ?? { node: process.execPath, script: realpathSync(process.argv[1] ?? '') };
      out(io, systemdUnit({ ...program, dataDir: layout.dataDir, user, host, port, startOptions }));
      return 0;
    },
  },
  {
    path: ['start'],
    args: [],
    options: ['host', 'port', 'rate-limit', 'log-queries', 'no-web', 'trust-proxy', 'web-insecure-http'],
    async run(invocation) {
      const { io, options } = invocation;
      const dataDir = requireDataDir(invocation);
      const port = options.port === undefined ? DEFAULT_PORT : parseCount(options.port, '--port', 65535);
      const { startServer } = await import('../server.ts');
      const server = await startServer({
        dataDir,
        host: options.host ?? DEFAULT_HOST,
        port,
        ...(options['rate-limit'] === undefined
          ? {}
          : { requestsPerMinute: parseCount(options['rate-limit'], '--rate-limit', 1_000_000) }),
        logQueries: options['log-queries'] === true,
        web: options['no-web'] !== true,
        trustProxy: options['trust-proxy'] === true,
        webInsecureHttp: options['web-insecure-http'] === true,
        log: (line) => void io.stdout.write(`${line}\n`),
        errorLog: (text) => void io.stderr.write(`${text}\n`),
      });
      await waitForShutdown(io.shutdown);
      await server.close();
      return 0;
    },
  },
  {
    path: ['admin', 'space', 'create'],
    args: ['NAME'],
    options: ['quota', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const quotaBytes = options.quota === undefined ? undefined : parseCount(options.quota, '--quota');
      const space = await adminClient(invocation).request<AdminSpace>('POST', `${ADMIN_PREFIX}/spaces`, {
        name: invocation.args[0],
        ...(quotaBytes === undefined ? {} : { quotaBytes }),
      });
      if (options.json) printJson(io, space);
      else out(io, `Created space ${space.name} (${space.id})`);
      return 0;
    },
  },
  {
    path: ['admin', 'space', 'list'],
    args: [],
    options: ['json'],
    async run(invocation) {
      const { io, options } = invocation;
      const response = await adminClient(invocation).request<AdminSpacesListResponse>('GET', `${ADMIN_PREFIX}/spaces`);
      if (options.json) printJson(io, response);
      else if (response.spaces.length === 0) out(io, 'No spaces.');
      else {
        out(
          io,
          table(
            ['NAME', 'ID', 'QUOTA', 'USED'],
            response.spaces.map((space) => [space.name, space.id, formatBytes(space.quotaBytes), String(space.usedBytes)]),
          ),
        );
      }
      return 0;
    },
  },
  {
    path: ['admin', 'space', 'rename'],
    args: ['OLD', 'NEW'],
    options: ['json'],
    async run(invocation) {
      const { io, options } = invocation;
      const [from = '', to = ''] = invocation.args;
      const patch: AdminUpdateSpaceRequest = { name: to };
      const space = await adminClient(invocation).request<AdminSpace>(
        'PATCH',
        `${ADMIN_PREFIX}/spaces/${segment(from)}`,
        patch,
      );
      if (options.json) printJson(io, space);
      else out(io, `Renamed space ${from} to ${space.name} (${space.id})`);
      return 0;
    },
  },
  {
    path: ['admin', 'agent', 'create'],
    args: ['NAME'],
    options: ['owner', 'space', 'role', 'token-file', 'json'],
    async run(invocation) {
      const { options } = invocation;
      if ((options.space === undefined) !== (options.role === undefined)) {
        throw new UsageError('--space and --role must be given together');
      }
      const grant =
        options.space === undefined
          ? undefined
          : { space: options.space, role: parseRole<SpaceRole>(options.role, ['read', 'write']) };
      const request: AdminCreateAgentRequest = {
        name: invocation.args[0] ?? '',
        ...(options.owner === undefined ? {} : { ownerNote: options.owner }),
        ...(grant === undefined ? {} : { grant }),
      };
      const client = adminClient(invocation);
      return issueAndDeliver(
        invocation,
        () => client.request<AdminCreateAgentResponse>('POST', `${ADMIN_PREFIX}/agents`, request),
        (response) => response.token,
        (response) => [
          `Created agent ${response.agent.name} (${response.agent.id}), credential ${response.token.credentialId}`,
          ...response.agent.grants.map((entry) => `Granted ${entry.role} on ${entry.spaceName}`),
        ],
        (response) => ({
          agent: response.agent,
          token: { agentId: response.token.agentId, credentialId: response.token.credentialId },
        }),
      );
    },
  },
  {
    path: ['admin', 'agent', 'list'],
    args: [],
    options: ['json'],
    async run(invocation) {
      const { io, options } = invocation;
      const response = await adminClient(invocation).request<AdminAgentsListResponse>('GET', `${ADMIN_PREFIX}/agents`);
      if (options.json) printJson(io, response);
      else if (response.agents.length === 0) out(io, 'No agents.');
      else {
        out(
          io,
          table(
            ['NAME', 'ID', 'OWNER', 'GRANTS', 'ACTIVE TOKENS'],
            response.agents.map((agent) => [
              agent.name,
              agent.id,
              agent.ownerNote === '' ? '-' : agent.ownerNote,
              agent.grants.length === 0 ? '-' : agent.grants.map((grant) => `${grant.spaceName}:${grant.role}`).join(','),
              String(agent.credentials.filter((credential) => credential.revokedAt === null).length),
            ]),
          ),
        );
      }
      return 0;
    },
  },
  {
    path: ['admin', 'agent', 'show'],
    args: ['NAME'],
    options: ['json'],
    async run(invocation) {
      const { io, options } = invocation;
      const agent = await adminClient(invocation).request<AdminAgent>(
        'GET',
        `${ADMIN_PREFIX}/agents/${segment(invocation.args[0] ?? '')}`,
      );
      if (options.json) printJson(io, agent);
      else out(io, describeAgent(agent));
      return 0;
    },
  },
  {
    path: ['admin', 'token', 'issue'],
    args: ['AGENT'],
    options: ['token-file', 'json'],
    async run(invocation) {
      const agent = invocation.args[0] ?? '';
      const client = adminClient(invocation);
      return issueAndDeliver(
        invocation,
        () => client.request<AdminIssuedToken>('POST', `${ADMIN_PREFIX}/agents/${segment(agent)}/tokens`),
        (response) => response,
        (response) => [`Issued credential ${response.credentialId} for agent ${agent}`],
        (response) => ({ agentId: response.agentId, credentialId: response.credentialId }),
      );
    },
  },
  {
    path: ['admin', 'token', 'revoke'],
    args: ['AGENT'],
    options: ['credential', 'all', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      if ((options.credential === undefined) === (options.all !== true)) {
        throw new UsageError('give exactly one of --credential ID or --all');
      }
      const agent = invocation.args[0] ?? '';
      const request: AdminRevokeTokensRequest =
        options.credential === undefined ? { all: true } : { credentialId: options.credential };
      const response = await adminClient(invocation).request<AdminRevokeTokensResponse>(
        'POST',
        `${ADMIN_PREFIX}/agents/${segment(agent)}/tokens/revoke`,
        request,
      );
      if (options.json) printJson(io, response);
      else if (response.revoked === 0) out(io, `Nothing to revoke for agent ${agent}`);
      else out(io, `Revoked ${response.revoked} credential${response.revoked === 1 ? '' : 's'} of agent ${agent}`);
      return 0;
    },
  },
  {
    path: ['admin', 'grant', 'set'],
    args: ['AGENT'],
    options: ['space', 'role', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      if (options.space === undefined) throw new UsageError('--space is required');
      const choice = parseRole<SpaceRole | 'none'>(options.role, ['read', 'write', 'none']);
      const request: AdminSetGrantRequest = { space: options.space, role: choice === 'none' ? null : choice };
      const agent = await adminClient(invocation).request<AdminAgent>(
        'PUT',
        `${ADMIN_PREFIX}/agents/${segment(invocation.args[0] ?? '')}/grants`,
        request,
      );
      if (options.json) printJson(io, agent);
      else if (choice === 'none') out(io, `Agent ${agent.name} has no access to ${options.space}`);
      else out(io, `Agent ${agent.name} has ${choice} access to ${options.space}`);
      return 0;
    },
  },
  {
    path: ['admin', 'raw', 'archive'],
    args: [],
    options: ['space', 'id', 'path', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const response = await adminClient(invocation).request<AdminRawArchiveResponse>(
        'POST',
        `${ADMIN_PREFIX}/spaces/${segment(space)}/raw/archive`,
        rawRef(invocation),
      );
      if (options.json) printJson(io, response);
      else {
        const lines = [`Archived source ${response.rawId} in ${space}`];
        if (response.hiddenWikis.length === 0) lines.push('No wiki entries cited it.');
        else {
          lines.push(`Hidden ${response.hiddenWikis.length} wiki entr${response.hiddenWikis.length === 1 ? 'y' : 'ies'} that cited it:`);
          for (const wiki of response.hiddenWikis) lines.push(`  ${wiki.slug} (${wiki.wikiId})`);
        }
        out(io, lines.join('\n'));
      }
      return 0;
    },
  },
  {
    path: ['admin', 'raw', 'restore'],
    args: [],
    options: ['space', 'id', 'path', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const response = await adminClient(invocation).request<AdminRawRestoreResponse>(
        'POST',
        `${ADMIN_PREFIX}/spaces/${segment(space)}/raw/restore`,
        rawRef(invocation),
      );
      if (options.json) printJson(io, response);
      else out(io, `Restored source ${response.rawId} in ${space}. Wiki entries hidden with it stay hidden.`);
      return 0;
    },
  },
  {
    path: ['admin', 'raw', 'purge'],
    args: [],
    options: ['space', 'id', 'path', 'with-entries', 'yes', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const ref = rawRef(invocation);
      requireYes(invocation, 'This erases every version of the source for good');
      const response = await adminClient(invocation).request<AdminRawPurgeResponse>(
        'POST',
        `${ADMIN_PREFIX}/spaces/${segment(space)}/raw/purge`,
        { ...ref, ...(options['with-entries'] ? { withEntries: true } : {}) },
      );
      if (options.json) printJson(io, response);
      else {
        const lines = [
          response.versions === 0
            ? `Source ${response.rawId} in ${space} had been purged before`
            : `Purged source ${response.rawId} in ${space}: ${response.versions} version${response.versions === 1 ? '' : 's'} erased`,
        ];
        if (response.hiddenWikis.length > 0) {
          lines.push(`Hidden ${response.hiddenWikis.length} wiki entr${response.hiddenWikis.length === 1 ? 'y' : 'ies'} that cited it:`);
          for (const wiki of response.hiddenWikis) lines.push(`  ${wiki.slug} (${wiki.wikiId})`);
        }
        for (const wiki of response.purgedWikis) lines.push(describePurged(wiki));
        if (response.citingWikis.length > 0) {
          lines.push('Revisions written from this source still hold their text, which may repeat what was purged:');
          for (const wiki of response.citingWikis) {
            lines.push(`  ${wiki.slug} (${wiki.wikiId}, ${wiki.status})  revisions ${wiki.revs.join(',')}`);
          }
          lines.push('Erase them with "admin wiki purge-revisions", or run this command again with --with-entries.');
        }
        lines.push(PURGE_LIMITS);
        out(io, lines.join('\n'));
      }
      return 0;
    },
  },
  {
    path: ['admin', 'wiki', 'purge-revisions'],
    args: [],
    options: ['space', 'id', 'slug', 'revs', 'all', 'yes', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const ref = wikiRef(invocation);
      if ((options.revs === undefined) === (options.all !== true)) throw new UsageError('give exactly one of --revs N[,N...] or --all');
      const revs = options.revs?.split(',').map((rev) => parseCount(rev.trim(), '--revs'));
      if (revs?.some((rev) => rev < 1)) throw new UsageError('--revs takes revision numbers, starting at 1');
      requireYes(invocation, 'This erases the text of the revisions for good');
      const response = await adminClient(invocation).request<AdminPurgedRevisions>(
        'POST',
        `${ADMIN_PREFIX}/spaces/${segment(space)}/wiki/purge-revisions`,
        { ...ref, ...(revs === undefined ? { all: true } : { revs }) },
      );
      if (options.json) printJson(io, response);
      else out(io, `${describePurged(response)}\n${PURGE_LIMITS}`);
      return 0;
    },
  },
  {
    path: ['admin', 'wiki', 'archive'],
    args: [],
    options: ['space', 'id', 'slug', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const response = await adminClient(invocation).request<AdminWikiStateResponse>(
        'POST',
        `${ADMIN_PREFIX}/spaces/${segment(space)}/wiki/archive`,
        wikiRef(invocation),
      );
      if (options.json) printJson(io, response);
      else out(io, `Archived wiki entry ${response.slug} (${response.wikiId}) in ${space}`);
      return 0;
    },
  },
  {
    path: ['admin', 'wiki', 'restore'],
    args: [],
    options: ['space', 'id', 'slug', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const response = await adminClient(invocation).request<AdminWikiStateResponse>(
        'POST',
        `${ADMIN_PREFIX}/spaces/${segment(space)}/wiki/restore`,
        wikiRef(invocation),
      );
      if (options.json) printJson(io, response);
      else out(io, `Restored wiki entry ${response.slug} (${response.wikiId}) in ${space}`);
      return 0;
    },
  },
  {
    path: ['admin', 'tag', 'list'],
    args: [],
    options: ['space', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const response = await adminClient(invocation).request<TagListResponse>('GET', `${ADMIN_PREFIX}/spaces/${segment(space)}/tags`);
      if (options.json) printJson(io, response);
      else if (response.tags.length === 0) out(io, `No tags in ${space}.`);
      else out(io, table(['TAG', 'ENTRIES', 'SOURCES'], response.tags.map((usage) => [usage.tag, String(usage.wikis), String(usage.raws)])));
      return 0;
    },
  },
  {
    path: ['admin', 'tag', 'rename'],
    args: ['OLD', 'NEW'],
    options: ['space', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const body: AdminTagRenameRequest = { from: invocation.args[0]!, to: invocation.args[1]! };
      const response = await adminClient(invocation).request<AdminTagChangeResponse>(
        'POST',
        `${ADMIN_PREFIX}/spaces/${segment(space)}/tags/rename`,
        body,
      );
      if (options.json) printJson(io, response);
      else out(io, `Renamed "${body.from}" to "${body.to}" in ${space}: ${response.wikis} entries and ${response.raws} sources changed`);
      return 0;
    },
  },
  {
    path: ['admin', 'tag', 'delete'],
    args: ['TAG'],
    options: ['space', 'yes', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const body: AdminTagDeleteRequest = { tag: invocation.args[0]! };
      if (options.yes !== true) {
        throw new UsageError(`this takes "${body.tag}" and every tag under it off everything in ${space}; add --yes to go ahead`);
      }
      const response = await adminClient(invocation).request<AdminTagChangeResponse>(
        'POST',
        `${ADMIN_PREFIX}/spaces/${segment(space)}/tags/delete`,
        body,
      );
      if (options.json) printJson(io, response);
      else out(io, `Deleted "${body.tag}" in ${space}: taken off ${response.wikis} entries and ${response.raws} sources`);
      return 0;
    },
  },
  {
    path: ['admin', 'withdrawn'],
    args: [],
    options: ['space', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const response = await adminClient(invocation).request<AdminWithdrawnResponse>('GET', `${ADMIN_PREFIX}/spaces/${segment(space)}/withdrawn`);
      if (options.json) printJson(io, response);
      else if (response.raws.length + response.wikis.length === 0) out(io, `Nothing is archived or hidden in ${space}.`);
      else {
        const lines: string[] = [];
        if (response.raws.length > 0) {
          lines.push('Archived sources', table(['PATH', 'ID', 'SINCE'], response.raws.map((raw) => [raw.path, raw.rawId, raw.updatedAt])), '');
        }
        if (response.wikis.length > 0) {
          lines.push(
            'Entries out of service',
            table(
              ['SLUG', 'STATUS', 'WHY', 'ID', 'SINCE'],
              response.wikis.map((wiki) => [wiki.slug, wiki.status, wiki.hiddenReason ?? 'archived by the administrator', wiki.wikiId, wiki.updatedAt]),
            ),
          );
        }
        if (response.truncated) lines.push('', 'There is more than is listed here.');
        out(io, lines.join('\n').trimEnd());
      }
      return 0;
    },
  },
  {
    path: ['admin', 'audit'],
    args: [],
    options: ['space', 'limit', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const query = new URLSearchParams();
      if (options.space !== undefined) query.set('space', options.space);
      if (options.limit !== undefined) query.set('limit', String(parseCount(options.limit, '--limit', 500)));
      const suffix = query.size === 0 ? '' : `?${query.toString()}`;
      const response = await adminClient(invocation).request<AdminAuditResponse>('GET', `${ADMIN_PREFIX}/audit${suffix}`);
      if (options.json) printJson(io, response);
      else if (response.events.length === 0) out(io, 'No audit events.');
      else {
        out(
          io,
          table(
            ['AT', 'WHO', 'ACTION', 'SPACE', 'TARGET', 'DETAIL'],
            response.events.map((event) => [
              event.at,
              event.actorKind === 'agent' ? (event.actorName ?? 'agent') : event.actorKind,
              event.action,
              event.spaceName ?? event.spaceId ?? '',
              event.targetId === null ? '' : `${event.targetId}${event.targetRev === null ? '' : `@${event.targetRev}`}`,
              Object.entries(event.detail)
                .map(([key, value]) => `${key}=${value}`)
                .join(' '),
            ]),
          ),
        );
      }
      return 0;
    },
  },
  {
    path: ['admin', 'web', 'status'],
    args: [],
    options: ['json'],
    async run(invocation) {
      const { io, options } = invocation;
      const status = await adminClient(invocation).request<AdminWebStatus>('GET', `${ADMIN_PREFIX}/web`);
      if (options.json) printJson(io, status);
      else {
        out(
          io,
          [
            `Web interface:           ${status.enabled ? 'served' : 'off (the server was started with --no-web, or its files are missing)'}`,
            `Administrator sign-in:   ${status.adminPassword ? 'a password is set' : 'not possible: no password is set'}`,
            `Sessions:                ${status.sessions.agent} with an access token, ${status.sessions.admin} as administrator`,
          ].join('\n'),
        );
      }
      return 0;
    },
  },
  {
    path: ['admin', 'web', 'password'],
    args: [],
    options: ['password-file', 'password-stdin', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      if (options['password-stdin'] === true && options['password-file'] !== undefined) {
        throw new UsageError('--password-file is where a generated password is written; it cannot be combined with --password-stdin');
      }
      const body: AdminSetWebPasswordRequest = {};
      if (options['password-stdin'] === true) {
        let text = '';
        for await (const chunk of io.stdin ?? process.stdin) {
          text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          if (text.length > 4096) break;
        }
        const [line = ''] = text.split(/\r?\n/);
        if (line === '') throw new UsageError('--password-stdin found no password on standard input');
        body.password = line;
      }
      const file = options['password-file'] === undefined ? undefined : openTokenFile(options['password-file'], 'password');
      let response: AdminSetWebPasswordResponse;
      try {
        response = await adminClient(invocation).request<AdminSetWebPasswordResponse>('PUT', `${ADMIN_PREFIX}/web/password`, body);
      } catch (error) {
        file?.discard();
        throw error;
      }
      const ended = response.sessionsEnded > 0 ? ` ${response.sessionsEnded} administrator session(s) were signed out.` : '';
      const summary = `The administrator password of the web interface is set.${ended}`;
      if (response.password === undefined) {
        file?.discard();
        if (options.json) printJson(io, response);
        else out(io, summary);
        return 0;
      }
      if (file) {
        try {
          file.save(response.password);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new OperatorError('token_file', `The password was set, but could not be written to ${file.path}: ${reason}. Run the command again to set a new one.`);
        }
        if (options.json) printJson(io, { sessionsEnded: response.sessionsEnded, passwordFile: file.path });
        else out(io, `${summary}\nPassword written to ${file.path}`);
        return 0;
      }
      if (options.json) printJson(io, response);
      else {
        err(io, summary);
        out(io, response.password);
      }
      err(io, 'This password will not be shown again. Store it now.');
      return 0;
    },
  },
  {
    path: ['admin', 'web', 'disable'],
    args: [],
    options: ['json'],
    async run(invocation) {
      const { io, options } = invocation;
      const response = await adminClient(invocation).request<AdminClearWebPasswordResponse>('DELETE', `${ADMIN_PREFIX}/web/password`);
      if (options.json) printJson(io, response);
      else {
        out(
          io,
          response.removed
            ? `The administrator password is removed; ${response.sessionsEnded} administrator session(s) were signed out. Nobody can sign in as administrator over the network now.`
            : 'No administrator password was set.',
        );
      }
      return 0;
    },
  },
  {
    path: ['admin', 'web', 'logout'],
    args: [],
    options: ['kind', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const kind = options.kind ?? 'all';
      if (kind !== 'agent' && kind !== 'admin' && kind !== 'all') throw new UsageError('--kind must be one of: agent, admin, all');
      const body: AdminRevokeWebSessionsRequest = { kind };
      const response = await adminClient(invocation).request<AdminRevokeWebSessionsResponse>('POST', `${ADMIN_PREFIX}/web/sessions/revoke`, body);
      if (options.json) printJson(io, response);
      else out(io, `Ended ${response.ended} web session(s).`);
      return 0;
    },
  },
  {
    path: ['admin', 'rules', 'show'],
    args: [],
    options: ['out', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const rules = await adminClient(invocation).request<AdminRulesResponse>('GET', `${ADMIN_PREFIX}/rules`);
      // The file is written whatever the output format: `--json` chooses how the result is
      // reported, never whether the command does what it was asked to.
      if (options.out !== undefined) {
        try {
          writeFileSync(options.out, rules.text, { flag: 'wx' });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new OperatorError('output_file', `Cannot write ${options.out}: ${reason}`);
        }
      }
      if (options.json) printJson(io, options.out === undefined ? rules : { ...rules, writtenTo: options.out });
      else if (options.out !== undefined) out(io, `Rules ${rules.version} (${rules.origin}) written to ${options.out}`);
      else {
        err(io, `Rules ${rules.version} (${rules.origin})`);
        out(io, rules.text);
      }
      return 0;
    },
  },
  {
    path: ['admin', 'rules', 'set'],
    args: [],
    options: ['rules-version', 'file', 'config', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      if (options['rules-version'] === undefined) throw new UsageError('--rules-version is required');
      if (options.file === undefined) throw new UsageError('--file is required');
      const request: AdminReplaceRulesRequest = {
        version: options['rules-version'],
        text: readInputFile(options.file, 'rules file'),
      };
      if (options.config !== undefined) {
        try {
          request.config = JSON.parse(readInputFile(options.config, 'rules config')) as Record<string, unknown>;
        } catch (error) {
          if (error instanceof OperatorError) throw error;
          throw new OperatorError('input_file', `${options.config} is not valid JSON`);
        }
      }
      const rules = await adminClient(invocation).request<AdminRulesResponse>('PUT', `${ADMIN_PREFIX}/rules`, request);
      if (options.json) printJson(io, rules);
      else out(io, `Compile rules are now ${rules.version}. Agents holding an older context will be told to fetch a new one.`);
      return 0;
    },
  },
  {
    path: ['admin', 'rules', 'reset'],
    args: [],
    options: ['lang', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      if (options.lang !== undefined && options.lang !== 'zh' && options.lang !== 'en') {
        throw new UsageError('--lang must be zh or en');
      }
      const rules = await adminClient(invocation).request<AdminRulesResponse>(
        'POST',
        `${ADMIN_PREFIX}/rules/reset`,
        options.lang === undefined ? undefined : { language: options.lang },
      );
      if (options.json) printJson(io, rules);
      else out(io, `Compile rules are the built-in ${rules.version} (${rules.language ?? 'zh'})`);
      return 0;
    },
  },
  {
    path: ['admin', 'stats'],
    args: [],
    options: ['space', 'days', 'json'],
    async run(invocation) {
      const { io, options } = invocation;
      const space = requireSpace(invocation);
      const days = options.days === undefined ? undefined : parseCount(options.days, '--days', 366);
      if (days === 0) throw new UsageError('--days must be at least 1');
      const response = await adminClient(invocation).request<AdminSpaceStatsResponse>(
        'GET',
        `${ADMIN_PREFIX}/spaces/${segment(space)}/stats${days === undefined ? '' : `?days=${days}`}`,
      );
      if (options.json) printJson(io, response);
      else out(io, describeStats(response));
      return 0;
    },
  },
];

// ---- Entry point ----

function findCommand(positionals: readonly string[]): CommandSpec {
  const command = COMMANDS.find((spec) => spec.path.every((word, index) => positionals[index] === word));
  if (!command) {
    throw new UsageError(positionals.length === 0 ? 'a command is required' : `unknown command "${positionals.join(' ')}"`);
  }
  return command;
}

function prepare(argv: readonly string[]): { command: CommandSpec; invocation: Omit<Invocation, 'io'> } | 'help' | 'version' {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    // Keep the first sentence: the rest of Node's message is advice about `--` that does not apply here.
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(message.split('. ')[0] ?? message);
  }
  const options: OptionValues = parsed.values;
  if (options.help) return 'help';
  if (options.version) return 'version';

  const command = findCommand(parsed.positionals);
  const name = command.path.join(' ');
  const args = parsed.positionals.slice(command.path.length);
  if (args.length < command.args.length) throw new UsageError(`"${name}" needs ${command.args[args.length]}`);
  if (args.length > command.args.length) {
    throw new UsageError(`"${name}" got an unexpected argument "${args[command.args.length]}"`);
  }
  for (const key of Object.keys(options) as OptionName[]) {
    if (key !== 'data' && !command.options.includes(key)) {
      throw new UsageError(`--${key} cannot be used with "${name}"`);
    }
  }
  return { command, invocation: { args, options } };
}

function failure(error: unknown): { code: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return { code: typeof code === 'string' ? code : 'internal', message };
}

/**
 * With `--json` a failure is one JSON line on standard error, shaped like the error body of
 * the API, so that a caller reading JSON never has to parse prose. Decided from the raw
 * arguments: the command line may be what is wrong.
 */
function reportFailure(io: CliIo, argv: readonly string[], problem: { code: string; message: string }, usage: boolean): void {
  if (argv.includes('--json')) {
    err(io, JSON.stringify({ ...problem, retryable: RETRYABLE_CODES.has(problem.code as ErrorCode) }));
  } else {
    err(io, usage ? `error: ${problem.message}\n\n${USAGE}` : `error: ${problem.message} (${problem.code})`);
  }
}

function defaultIo(): CliIo {
  return { stdout: process.stdout, stderr: process.stderr, env: process.env };
}

/**
 * Runs one command and returns the process exit code:
 * 0 success, 1 the operation failed, 2 the command line was wrong.
 */
export async function main(argv: readonly string[], io: CliIo = defaultIo()): Promise<number> {
  try {
    const prepared = prepare(argv);
    if (prepared === 'help') {
      out(io, USAGE);
      return 0;
    }
    if (prepared === 'version') {
      out(io, SERVER_VERSION);
      return 0;
    }
    return await prepared.command.run({ ...prepared.invocation, io });
  } catch (error) {
    if (error instanceof UsageError) {
      reportFailure(io, argv, { code: 'usage', message: error.message }, true);
      return 2;
    }
    reportFailure(io, argv, failure(error), false);
    return 1;
  }
}
