import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdminCreateAgentResponse, SpaceRole } from '@llmwiki/contracts';

import { initDataDir, startServer, type RunningServer, type StartOptions } from '../src/server.ts';

export interface TempDir {
  /** An existing, empty directory. */
  root: string;
  /** A path inside it that does not exist yet: a data directory for `initDataDir` to create. */
  dataDir: string;
  remove(): void;
}

/**
 * Unix socket paths are limited to about 104 bytes, so data directories used by tests must be
 * short. Falls back to /tmp when the configured temp directory is itself a long path.
 */
export function makeTempDir(): TempDir {
  const base = Buffer.byteLength(tmpdir()) <= 60 ? tmpdir() : '/tmp';
  const root = mkdtempSync(join(base, 'lw-'));
  return {
    root,
    dataDir: join(root, 'd'),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

export type Target = { port: number } | { socketPath: string };

export interface CallOptions {
  token?: string;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as is, for malformed-body tests. */
  rawBody?: string;
}

export interface CallResult {
  status: number;
  /** Parsed JSON, or undefined when the response was not JSON. Tests check it field by field. */
  body: any;
  text: string;
  headers: IncomingHttpHeaders;
}

/** One HTTP request on a fresh connection, over TCP or a Unix socket. */
export function call(target: Target, method: string, path: string, options: CallOptions = {}): Promise<CallResult> {
  return new Promise((resolve, reject) => {
    const payload =
      options.rawBody !== undefined
        ? Buffer.from(options.rawBody, 'utf8')
        : options.body !== undefined
          ? Buffer.from(JSON.stringify(options.body), 'utf8')
          : undefined;
    const outgoing = request(
      {
        ...('port' in target ? { host: '127.0.0.1', port: target.port } : { socketPath: target.socketPath }),
        method,
        path,
        agent: false,
        headers: {
          connection: 'close',
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: unknown;
          try {
            body = JSON.parse(text);
          } catch {
            body = undefined;
          }
          resolve({ status: response.statusCode ?? 0, body, text, headers: response.headers });
        });
      },
    );
    outgoing.once('error', reject);
    outgoing.end(payload);
  });
}

export interface TestServer {
  dataDir: string;
  server: RunningServer;
  /** Every line the server wrote to its log sink. */
  logs: string[];
  /** Every text the server wrote to its error sink. */
  errors: string[];
  api(method: string, path: string, options?: CallOptions): Promise<CallResult>;
  admin(method: string, path: string, body?: unknown): Promise<CallResult>;
  createSpace(name: string): Promise<string>;
  createAgent(name: string, grant?: { space: string; role: SpaceRole }): Promise<AdminCreateAgentResponse>;
  /** Closes the server and deletes the data directory. */
  stop(): Promise<void>;
}

/** Initialises a fresh data directory and starts a real server on it, on a free port. */
export async function startTestServer(overrides: Partial<StartOptions> = {}): Promise<TestServer> {
  const temp = makeTempDir();
  const logs: string[] = [];
  const errors: string[] = [];
  let server: RunningServer;
  try {
    await initDataDir({ dataDir: temp.dataDir });
    server = await startServer({
      dataDir: temp.dataDir,
      port: 0,
      log: (line) => logs.push(line),
      errorLog: (text) => errors.push(text),
      ...overrides,
    });
  } catch (error) {
    temp.remove();
    throw error;
  }

  const admin = (method: string, path: string, body?: unknown): Promise<CallResult> =>
    call({ socketPath: server.adminSocketPath }, method, path, body === undefined ? {} : { body });

  return {
    dataDir: temp.dataDir,
    server,
    logs,
    errors,
    api: (method, path, options) => call({ port: server.port }, method, path, options),
    admin,
    async createSpace(name) {
      const reply = await admin('POST', '/admin/spaces', { name });
      if (reply.status !== 201) throw new Error(`Could not create space ${name}: ${reply.text}`);
      return reply.body.id as string;
    },
    async createAgent(name, grant) {
      const reply = await admin('POST', '/admin/agents', { name, ...(grant ? { grant } : {}) });
      if (reply.status !== 201) throw new Error(`Could not create agent ${name}: ${reply.text}`);
      return reply.body as AdminCreateAgentResponse;
    },
    async stop() {
      await server.close();
      temp.remove();
    },
  };
}
