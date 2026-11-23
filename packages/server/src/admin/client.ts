import { request } from 'node:http';

import type { ErrorBody } from '@llmwiki/contracts';

import { OperatorError } from '../operator-error.ts';

/** A non-2xx answer from the admin API, carrying the server's own code and message. */
export class AdminApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.code = code;
  }
}

export interface AdminClient {
  /** Sends one request and returns the parsed JSON body of a 2xx response. */
  request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T>;
}

function isErrorBody(value: unknown): value is ErrorBody {
  if (typeof value !== 'object' || value === null) return false;
  const body = value as { code?: unknown; message?: unknown };
  return typeof body.code === 'string' && typeof body.message === 'string';
}

function connectionError(error: unknown, socketPath: string, dataDir: string): OperatorError {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTDIR') {
    return new OperatorError(
      'server_not_running',
      `The server is not running for this data directory (${dataDir}). Start it with "llmwiki-server start --data ${dataDir}".`,
      { cause: error },
    );
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new OperatorError(
      'admin_unreachable',
      `Permission denied on the admin socket ${socketPath}. Run this command as the user that owns the data directory.`,
      { cause: error },
    );
  }
  const reason = error instanceof Error ? error.message : String(error);
  return new OperatorError('admin_unreachable', `Cannot reach the admin socket ${socketPath}: ${reason}`, {
    cause: error,
  });
}

/**
 * Talks to a running server over HTTP on its Unix socket. It never opens the database:
 * the server process is the only writer.
 */
export function createAdminClient(socketPath: string, dataDir: string): AdminClient {
  return {
    request<T>(method: string, path: string, body?: unknown): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
        const outgoing = request(
          {
            socketPath,
            method,
            path,
            // One request per connection: the CLI exits right after, and nothing should linger.
            agent: false,
            headers: {
              accept: 'application/json',
              connection: 'close',
              ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.once('error', (error) => reject(connectionError(error, socketPath, dataDir)));
            response.once('end', () => {
              const status = response.statusCode ?? 0;
              let parsed: unknown;
              try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch {
                reject(new OperatorError('admin_unreachable', `The admin socket ${socketPath} did not answer with JSON`));
                return;
              }
              if (status >= 200 && status < 300) resolve(parsed as T);
              else if (isErrorBody(parsed)) reject(new AdminApiError(status, parsed.code, parsed.message));
              else reject(new AdminApiError(status, 'internal', `The server answered with status ${status}`));
            });
          },
        );
        outgoing.once('error', (error) => reject(connectionError(error, socketPath, dataDir)));
        outgoing.end(payload);
      });
    },
  };
}
