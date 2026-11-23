import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type ListenOptions } from 'node:net';
import { join } from 'node:path';

import { buildAdminRouter } from './admin/routes.ts';
import { buildApiRouter } from './api/routes.ts';
import { systemClock, type Clock } from './clock.ts';
import { DEFAULT_HOST, DEFAULT_PORT, MAX_SOCKET_PATH_BYTES, dataLayout, isLoopbackHost } from './config.ts';
import { openDatabase } from './db/driver.ts';
import { applyMigrations, loadMigrations, planMigrations, schemaVersion, type Migration } from './db/migrate.ts';
import { createListener, type AccessLogEntry } from './http/listener.ts';
import { DEFAULT_REQUESTS_PER_MINUTE, RateLimiter } from './identity/rate-limit.ts';
import { OperatorError } from './operator-error.ts';
import { findIndexProblems } from './retrieval/index-writer.ts';
import { rebuildIndex, type ReindexReport } from './retrieval/reindex.ts';
import { ensureTokenizerVersion } from './retrieval/search.ts';
import { QueryStatsRecorder } from './retrieval/stats.ts';
import { ensureRules } from './rules/store.ts';
import { assertRuntimeSupported } from './runtime-probe.ts';
import { LoginLimiter } from './web/login-limit.ts';
import { loadWebAssets } from './web/static.ts';

/** Receives one JSON object per line: access-log entries and `{ at, level, msg, … }` notices. */
export type LogSink = (line: string) => void;

export interface InitOptions {
  dataDir: string;
  clock?: Clock;
  log?: LogSink;
  /** Replaces the migrations shipped with this build. For tests. */
  migrations?: readonly Migration[];
}

export interface InitReport {
  /** Absolute path of the data directory. */
  dataDir: string;
  schemaVersion: number;
  /** True when this call created the schema from nothing. */
  created: boolean;
  /** Versions applied by this call; empty when the database was already current. */
  migrated: number[];
  /** Copy taken before an existing database was upgraded, otherwise null. */
  backupPath: string | null;
}

export interface StartOptions {
  dataDir: string;
  host?: string;
  /** 0 picks a free port; the one actually bound is reported on the result. */
  port?: number;
  clock?: Clock;
  log?: LogSink;
  /** Receives the stack of errors that were not meant for a caller. Defaults to stderr. */
  errorLog?: (text: string) => void;
  /** Replaces the migrations shipped with this build. For tests. */
  migrations?: readonly Migration[];
  /** Requests each token may make per minute on the public API; 0 turns the limit off. */
  requestsPerMinute?: number;
  /** Put the text of queries into the access log. Off by default. */
  logQueries?: boolean;
  /** Serve the web interface on the public port. On by default. */
  web?: boolean;
  /** The server sits behind a reverse proxy: take the caller's address, host and scheme from the headers it adds. */
  trustProxy?: boolean;
  /** Let people sign in to the web interface over plain HTTP from another machine. */
  webInsecureHttp?: boolean;
  /** Directory of the web files, in place of the one shipped with this build. For tests. */
  webDir?: string;
}

export interface RunningServer {
  host: string;
  /** The port actually bound. */
  port: number;
  adminSocketPath: string;
  /** Stops both listeners, checkpoints and closes the database, removes the socket. Idempotent. */
  close(): Promise<void>;
}

const SHUTDOWN_GRACE_MS = 5000;
const SOCKET_PROBE_TIMEOUT_MS = 1000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function notifier(log: LogSink, clock: Clock) {
  return (level: 'info' | 'warn', msg: string, fields: Record<string, string | number> = {}): void => {
    log(JSON.stringify({ at: clock(), level, msg, ...fields }));
  };
}

function prepareDirectory(path: string): void {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    // mkdir leaves the mode of an existing directory alone, so set it either way.
    chmodSync(path, 0o700);
  } catch (error) {
    throw new OperatorError('invalid_data_dir', `Cannot use ${path} as a data directory: ${describe(error)}`, {
      cause: error,
    });
  }
}

/** `2026-01-01T00:00:00.000Z` → `20260101T000000Z`, which is safe in a file name. */
function fileStamp(at: string): string {
  return at.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

type SocketState = 'absent' | 'stale' | 'alive';

/** Tells a socket left behind by a crash from one that a running server is listening on. */
async function probeSocket(path: string): Promise<SocketState> {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return 'absent';
    throw error;
  }
  if (!stats.isSocket()) {
    throw new OperatorError('socket_blocked', `${path} exists but is not a socket. Remove it and try again.`);
  }
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    const settle = (state: SocketState | OperatorError): void => {
      socket.destroy();
      if (typeof state === 'string') resolve(state);
      else reject(state);
    };
    // A listener that accepts nothing is still a listener: do not take its socket away.
    socket.setTimeout(SOCKET_PROBE_TIMEOUT_MS, () => settle('alive'));
    socket.once('connect', () => settle('alive'));
    socket.once('error', (error) => {
      const code = errnoOf(error);
      if (code === 'ECONNREFUSED') settle('stale');
      else if (code === 'ENOENT') settle('absent');
      else settle(new OperatorError('socket_blocked', `Cannot check the admin socket ${path}: ${describe(error)}`));
    });
  });
}

function listen(server: Server, options: ListenOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(options);
  });
}

function closeHttp(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    // Requests in flight get a moment to finish; after that their connections are cut.
    const timer = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS);
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections();
  });
}

/**
 * Rebuilds the search index of a data directory. Offline only: the server holds the one
 * write connection, and while the index is half-built every search would be wrong.
 */
export async function reindexDataDir(options: { dataDir: string }): Promise<ReindexReport> {
  const layout = dataLayout(options.dataDir);
  assertRuntimeSupported();
  if (!existsSync(layout.dbPath)) {
    throw new OperatorError('invalid_data_dir', `${layout.dataDir} has no database. Run "llmwiki-server init" first.`);
  }
  if ((await probeSocket(layout.adminSocketPath)) === 'alive') {
    throw new OperatorError('already_running', `A server is running on ${layout.dataDir}. Stop it before rebuilding the index.`);
  }
  const db = openDatabase({ path: layout.dbPath });
  try {
    if (planMigrations(db, loadMigrations()).pending.length > 0) {
      throw new OperatorError('invalid_data_dir', 'The database is older than this server. Run "llmwiki-server init" to upgrade it, then rebuild the index.');
    }
    const report = rebuildIndex(db);
    const problems = findIndexProblems(db);
    if (problems.length > 0) throw new Error(`The rebuilt index does not match the data: ${JSON.stringify(problems.slice(0, 5))}`);
    db.checkpoint();
    return report;
  } finally {
    db.close();
  }
}

/**
 * Creates the data directory and brings its database up to this build's schema.
 * Safe to run again: an up-to-date directory is left as it is.
 */
export async function initDataDir(options: InitOptions): Promise<InitReport> {
  const clock = options.clock ?? systemClock;
  const notify = notifier(options.log ?? (() => {}), clock);
  const layout = dataLayout(options.dataDir);

  // Before anything is created: an unsupported runtime should leave no trace on disk.
  assertRuntimeSupported();
  const migrations = options.migrations ?? loadMigrations();
  prepareDirectory(layout.dataDir);
  prepareDirectory(layout.backupsDir);

  // SQLite gives its -wal and -shm files the mode of the main file, so settle that first.
  closeSync(openSync(layout.dbPath, 'a', 0o600));
  chmodSync(layout.dbPath, 0o600);

  const db = openDatabase({ path: layout.dbPath });
  try {
    const plan = planMigrations(db, migrations);
    let backupPath: string | null = null;
    if (!plan.fresh && plan.pending.length > 0) {
      if ((await probeSocket(layout.adminSocketPath)) === 'alive') {
        throw new OperatorError(
          'already_running',
          `A server is running on ${layout.dataDir}. Stop it before upgrading the database.`,
        );
      }
      const from = plan.applied.at(-1)?.version ?? 0;
      backupPath = join(layout.backupsDir, `pre-upgrade-v${from}-${fileStamp(clock())}.db`);
      if (existsSync(backupPath)) {
        throw new OperatorError('invalid_data_dir', `Refusing to overwrite an existing backup: ${backupPath}`);
      }
      await db.backupTo(backupPath);
      chmodSync(backupPath, 0o600);
      notify('info', 'Backed up the database before upgrading', { path: backupPath, fromVersion: from });
    }
    const migrated = applyMigrations(db, plan.pending, clock);
    if (migrated.length > 0) notify('info', 'Applied migrations', { versions: migrated.join(',') });
    db.checkpoint();
    return {
      dataDir: layout.dataDir,
      schemaVersion: schemaVersion(db),
      created: plan.fresh,
      migrated,
      backupPath,
    };
  } finally {
    db.close();
  }
}

/**
 * Serves the public API on TCP and the admin API on a Unix socket inside the data directory.
 * Never creates or upgrades a database: that is `initDataDir`'s job, and an explicit step.
 */
export async function startServer(options: StartOptions): Promise<RunningServer> {
  const clock = options.clock ?? systemClock;
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const log = options.log ?? (() => {});
  const errorLog = options.errorLog ?? ((text: string) => void process.stderr.write(`${text}\n`));
  const notify = notifier(log, clock);
  const layout = dataLayout(options.dataDir);
  const socketPath = layout.adminSocketPath;
  const initHint = `Run "llmwiki-server init --data ${layout.dataDir}" first.`;

  assertRuntimeSupported();
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new OperatorError(
      'socket_path_too_long',
      `The admin socket path ${socketPath} is longer than ${MAX_SOCKET_PATH_BYTES} bytes. Use a data directory with a shorter path.`,
    );
  }
  // Checked before opening, because opening would create an empty database file.
  if (!existsSync(layout.dbPath)) {
    throw new OperatorError('not_initialized', `There is no database in ${layout.dataDir}. ${initHint}`);
  }

  const db = openDatabase({ path: layout.dbPath });
  const onUnexpectedError = (error: unknown): void =>
    errorLog(error instanceof Error ? (error.stack ?? error.message) : String(error));
  const access = (via: 'api' | 'admin') => (entry: AccessLogEntry): void => log(JSON.stringify({ ...entry, via }));
  let admin: Server | undefined;
  let api: Server | undefined;
  let socketBound = false;
  let queryStats: QueryStatsRecorder | undefined;

  try {
    const migrations = options.migrations ?? loadMigrations();
    const plan = planMigrations(db, migrations);
    if (plan.fresh) {
      throw new OperatorError('not_initialized', `The database in ${layout.dataDir} has no schema yet. ${initHint}`);
    }
    if (plan.pending.length > 0) {
      throw new OperatorError(
        'migrations_pending',
        `The database in ${layout.dataDir} is at schema version ${schemaVersion(db)}, but this server needs version ${migrations.length}. ${initHint}`,
      );
    }

    ensureTokenizerVersion(db);
    ensureRules(db, clock);
    queryStats = new QueryStatsRecorder(db, clock);
    const rateLimiter = new RateLimiter(options.requestsPerMinute ?? DEFAULT_REQUESTS_PER_MINUTE);
    const assets = options.web === false ? undefined : loadWebAssets(options.webDir);
    if (options.web !== false && assets === undefined) notify('warn', 'The files of the web interface are missing from this installation; it is not served');
    const web = assets === undefined ? undefined : { trustProxy: options.trustProxy === true, insecureHttp: options.webInsecureHttp === true };
    const deps = { db, clock, queryStats, webEnabled: web !== undefined };
    admin = createServer(createListener(buildAdminRouter(deps), { onAccess: access('admin'), onUnexpectedError }));
    api = createServer(
      createListener(
        buildApiRouter({
          ...deps,
          rateLimiter,
          logQueries: options.logQueries === true,
          ...(web === undefined || assets === undefined ? {} : { web, webInterface: { web, loginLimiter: new LoginLimiter(), assets } }),
        }),
        { onAccess: access('api'), onUnexpectedError },
      ),
    );

    const state = await probeSocket(socketPath);
    if (state === 'alive') {
      throw new OperatorError('already_running', `Another server is already running on ${layout.dataDir}.`);
    }
    if (state === 'stale') {
      rmSync(socketPath, { force: true });
      notify('info', 'Removed a stale admin socket');
    }
    try {
      await listen(admin, { path: socketPath });
    } catch (error) {
      if (errnoOf(error) === 'EADDRINUSE') {
        throw new OperatorError('already_running', `Another server is already running on ${layout.dataDir}.`);
      }
      throw new OperatorError('listen_failed', `Cannot listen on the admin socket ${socketPath}: ${describe(error)}`, {
        cause: error,
      });
    }
    socketBound = true;
    chmodSync(socketPath, 0o600);

    if (!isLoopbackHost(host)) {
      notify(
        'warn',
        `Listening on ${host}, which is reachable from other machines. This server speaks plain HTTP: terminate HTTPS in front of it, or tokens and documents travel unencrypted.`,
      );
    }
    try {
      await listen(api, { host, port });
    } catch (error) {
      const code = errnoOf(error);
      const reason =
        code === 'EADDRINUSE'
          ? 'the address is already in use'
          : code === 'EADDRNOTAVAIL'
            ? 'the address does not belong to this machine'
            : code === 'EACCES'
              ? 'permission denied'
              : describe(error);
      throw new OperatorError('listen_failed', `Cannot listen on ${host}:${port}: ${reason}`, { cause: error });
    }
  } catch (error) {
    await Promise.all([admin, api].map((server) => (server ? closeHttp(server) : undefined)));
    if (socketBound) rmSync(socketPath, { force: true });
    queryStats?.close();
    db.close();
    throw error;
  }

  for (const server of [admin, api]) server.on('error', onUnexpectedError);
  const address = api.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : port;
  notify('info', 'Server started', { host, port: boundPort, adminSocket: socketPath });

  const listeners = [api, admin];
  let closing: Promise<void> | undefined;
  return {
    host,
    port: boundPort,
    adminSocketPath: socketPath,
    close() {
      closing ??= (async () => {
        await Promise.all(listeners.map(closeHttp));
        try {
          // Buffered query statistics are written out before the final checkpoint.
          queryStats?.close();
          db.checkpoint();
        } catch (error) {
          onUnexpectedError(error);
        }
        db.close();
        rmSync(socketPath, { force: true });
        notify('info', 'Server stopped');
      })();
      return closing;
    },
  };
}
