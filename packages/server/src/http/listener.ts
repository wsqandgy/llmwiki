import type { IncomingHttpHeaders, IncomingMessage, RequestListener, ServerResponse } from 'node:http';

import { errorBody, type ErrorBody } from '@llmwiki/contracts';

import { isDbError } from '../db/driver.ts';
import { ApiError } from '../errors.ts';
import type { Router } from './router.ts';

export const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;

export interface RequestContext {
  method: string;
  params: Readonly<Record<string, string>>;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  /** Address of the peer of this connection: the caller, or the reverse proxy in front of the server. */
  remoteAddress: string;
  /**
   * Reads the body as JSON. Bodies larger than `limitBytes` are rejected with
   * `payload_too_large` without being buffered. May be called once.
   */
  json(limitBytes?: number): Promise<unknown>;
  /**
   * Extra fields for this request's access-log line, such as the agent id.
   * Never put tokens, queries or document content here.
   */
  log: Record<string, string | number>;
}

export interface Reply {
  /** Defaults to 200. */
  status?: number;
  /** Sent as JSON, unless `raw` is given. */
  body: unknown;
  /** Added to the response; a name given here replaces the default of the same name. */
  headers?: Readonly<Record<string, string | readonly string[]>>;
  /** Bytes to send as they are, for the files of the web interface. */
  raw?: { contentType: string; data: Buffer };
}

export type Handler = (context: RequestContext) => Reply | Promise<Reply>;

export interface AccessLogEntry {
  at: string;
  method: string;
  /** Route pattern, not the raw URL: paths and query strings can contain document names. */
  route: string;
  status: number;
  ms: number;
  [field: string]: string | number;
}

export interface ListenerOptions {
  onAccess?: (entry: AccessLogEntry) => void;
  /** Called with errors that were not meant for the caller. The response says only `internal`. */
  onUnexpectedError?: (error: unknown) => void;
}

function readJsonBody(request: IncomingMessage, limitBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers['content-length']);
    if (Number.isFinite(declared) && declared > limitBytes) {
      reject(new ApiError('payload_too_large', `Request body exceeds the limit of ${limitBytes} bytes`));
      return;
    }

    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      request.off('data', onData);
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      received += chunk.length;
      if (received > limitBytes) {
        fail(new ApiError('payload_too_large', `Request body exceeds the limit of ${limitBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    };

    request.on('data', onData);
    request.once('error', () => fail(new ApiError('invalid_request', 'The request body could not be read')));
    request.once('aborted', () => fail(new ApiError('invalid_request', 'The request was aborted')));
    request.once('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') {
        reject(new ApiError('invalid_request', 'A JSON request body is required'));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new ApiError('invalid_request', 'The request body is not valid JSON'));
      }
    });
  });
}

interface ErrorResponse {
  status: number;
  body: ErrorBody;
  headers?: Record<string, string>;
}

/** Standard headers that say the same thing as the error body, for clients that look there. */
function errorHeaders(error: ApiError): Record<string, string> | undefined {
  if (error.code === 'unauthenticated') return { 'www-authenticate': 'Bearer' };
  const retryAfter = error.details?.['retryAfterSeconds'];
  if (error.code === 'rate_limited' && typeof retryAfter === 'number') return { 'retry-after': String(retryAfter) };
  return undefined;
}

function toErrorResponse(error: unknown, options: ListenerOptions): ErrorResponse {
  if (error instanceof ApiError) {
    const headers = errorHeaders(error);
    return { status: error.status, body: error.toBody(), ...(headers ? { headers } : {}) };
  }
  if (isDbError(error, 'busy')) {
    return { status: 503, body: errorBody('busy', 'The database is busy; retry shortly') };
  }
  options.onUnexpectedError?.(error);
  return { status: 500, body: errorBody('internal', 'Internal error') };
}

function send(
  response: ServerResponse,
  status: number,
  body: unknown,
  closeConnection: boolean,
  extraHeaders: Readonly<Record<string, string | readonly string[]>> = {},
  raw?: Reply['raw'],
): void {
  const payload = raw ? raw.data : Buffer.from(JSON.stringify(body), 'utf8');
  response.writeHead(status, {
    'content-type': raw ? raw.contentType : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
    // Not for a handler to change: the length is a fact, and nothing here is to be sniffed.
    'content-length': payload.length,
    'x-content-type-options': 'nosniff',
    ...(closeConnection ? { connection: 'close' } : {}),
  });
  response.end(payload);
}

/** Builds the `node:http` request listener shared by the public API and the admin socket. */
export function createListener(router: Router<Handler>, options: ListenerOptions = {}): RequestListener {
  return (request, response) => {
    const started = performance.now();
    const method = request.method ?? 'GET';
    let route = '(unmatched)';
    const log: Record<string, string | number> = {};
    let bodyRead = false;

    const finish = (
      status: number,
      body: unknown,
      closeConnection = false,
      headers?: Readonly<Record<string, string | readonly string[]>>,
      raw?: Reply['raw'],
    ): void => {
      if (response.headersSent) return;
      send(response, status, body, closeConnection, headers, raw);
      if (closeConnection) {
        // The rest of an oversized or broken upload is not worth reading.
        response.once('finish', () => request.destroy());
      }
      options.onAccess?.({
        ...log,
        at: new Date().toISOString(),
        method,
        route,
        status,
        ms: Math.round(performance.now() - started),
      });
    };

    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      finish(400, errorBody('invalid_request', 'The request URL is not valid'));
      return;
    }

    const match = router.match(method, url.pathname);
    if (!match) {
      finish(404, errorBody('not_found', 'No such endpoint'));
      return;
    }
    route = match.pattern;

    const context: RequestContext = {
      method,
      params: match.params,
      query: url.searchParams,
      headers: request.headers,
      remoteAddress: request.socket.remoteAddress ?? '',
      log,
      json: (limitBytes = DEFAULT_BODY_LIMIT_BYTES) => {
        if (bodyRead) return Promise.reject(new Error('The request body was already read'));
        bodyRead = true;
        return readJsonBody(request, limitBytes);
      },
    };

    Promise.resolve()
      .then(() => match.handler(context))
      .then((reply) => finish(reply.status ?? 200, reply.body, false, reply.headers, reply.raw))
      .catch((error: unknown) => {
        const { status, body, headers } = toErrorResponse(error, options);
        // Which refusal it was, and for content which check: enough to see what agents run
        // into, and nothing of what they sent.
        const refusal = (body as { code?: unknown; details?: { check?: unknown } } | undefined) ?? {};
        if (typeof refusal.code === 'string') log['code'] = refusal.code;
        if (typeof refusal.details?.check === 'string') log['check'] = refusal.details.check;
        // After a body error the connection may still carry unread data, so do not reuse it.
        const bodyFailed = status === 413 || (bodyRead && !request.complete);
        finish(status, body, bodyFailed, headers);
      });
  };
}
