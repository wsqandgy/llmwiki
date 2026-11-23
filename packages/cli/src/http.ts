import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';

import { API_PREFIX, type MetaResponse } from '@llmwiki/contracts';

import { ApiError, CliError, errnoOf, reasonOf } from './errors.ts';
import { isPlainObject } from './files.ts';
import { compareVersions } from './version.ts';

/** Waits before the second, third, fourth and fifth attempt. */
export const RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];

const IDLE_TIMEOUT_MS = 60_000;

/** A server may ask for a longer wait than the backoff step; it is honoured up to this. */
const MAX_RETRY_AFTER_MS = 60_000;

/** A certificate that does not verify will not verify on the next attempt either. */
const CERTIFICATE_FAILURE = /^(CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|ERR_TLS_CERT_)/;

export interface ApiClientOptions {
  /** Canonical server URL, as returned by `normalizeServerUrl`. */
  baseUrl: string;
  token: string;
  cliVersion: string;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Told about every retry before the wait starts. */
  onRetry?: ((failure: CliError, delayMs: number) => void) | undefined;
  idleTimeoutMs?: number;
}

export interface RequestOptions {
  query?: Readonly<Record<string, string | number | undefined>>;
  /** Sent as JSON. */
  body?: unknown;
}

export interface ApiClient {
  /** Sends one request under `/api/v1` and returns the parsed JSON body of a 2xx response. */
  request<T>(method: string, path: string, options?: RequestOptions): Promise<T>;
  /** What the server said about itself on first contact. */
  meta(): Promise<MetaResponse>;
  /** Closes idle connections so the process can exit. */
  close(): void;
}

interface Reply {
  status: number;
  text: string;
  /** The `Retry-After` header in milliseconds, when it is a number of seconds. */
  retryAfterMs: number | undefined;
}

function retryAfterMs(header: string | undefined): number | undefined {
  return header !== undefined && /^\d{1,6}$/.test(header.trim()) ? Number(header.trim()) * 1000 : undefined;
}

function toApiError(reply: Reply, origin: string): ApiError {
  let body: unknown;
  try {
    body = JSON.parse(reply.text);
  } catch {
    body = undefined;
  }
  if (isPlainObject(body) && typeof body['code'] === 'string' && typeof body['message'] === 'string') {
    return new ApiError(reply.status, body['code'], body['message'], {
      retryable: body['retryable'] === true,
      ...(isPlainObject(body['details']) ? { details: body['details'] } : {}),
    });
  }
  return new ApiError(
    reply.status,
    'bad_response',
    `${origin} answered HTTP ${reply.status} without an LLMWiki error body; check the URL and any proxy in front of the server` +
      (reply.status >= 300 && reply.status < 400 ? ' (redirects are not followed)' : ''),
  );
}

/** Why no response arrived. Only failures that may pass on their own are marked retryable. */
function transportFailure(error: unknown, origin: string): CliError {
  const code = errnoOf(error) ?? '';
  const nested = (error as { errors?: unknown[] } | null)?.errors;
  const reason = reasonOf(error) || (Array.isArray(nested) && nested.length > 0 ? reasonOf(nested[0]) : '') || code || 'unknown error';
  const detail = reason.split('\n')[0]!.trim();

  if (CERTIFICATE_FAILURE.test(code)) {
    return new CliError('network_error', `cannot verify the TLS certificate of ${origin}: ${detail}`);
  }
  if (code === 'EPROTO' || code.startsWith('ERR_SSL_')) {
    return new CliError('network_error', `${origin} did not answer with TLS; if the server only speaks plain HTTP, use an http:// URL`);
  }
  if (code.startsWith('HPE_')) {
    return new CliError('network_error', `${origin} did not answer with HTTP; check the URL and the port`);
  }
  return new CliError('network_error', `cannot reach ${origin}: ${detail}`, { retryable: true });
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const base = new URL(options.baseUrl);
  const secure = base.protocol === 'https:';
  const agent = secure ? new HttpsAgent({ keepAlive: true }) : new HttpAgent({ keepAlive: true });
  const send = secure ? httpsRequest : httpRequest;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const prefix = `${base.pathname.replace(/\/+$/, '')}${API_PREFIX}`;

  /** One attempt. Rejects only when no complete response arrived. */
  function exchange(target: URL, method: string, headers: Record<string, string | number>, payload: Buffer | undefined): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      const outgoing = send(target, { method, agent, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('close', () => {
          if (!response.complete) reject(new Error('the connection closed before the response was complete'));
        });
        response.once('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            retryAfterMs: retryAfterMs(response.headers['retry-after']),
          }),
        );
      });
      outgoing.setTimeout(idleTimeoutMs, () => {
        outgoing.destroy(new Error(`no data from the server for ${Math.round(idleTimeoutMs / 1000)} seconds`));
      });
      outgoing.once('error', reject);
      outgoing.end(payload);
    });
  }

  async function call<T>(method: string, path: string, request: RequestOptions, authorized: boolean): Promise<T> {
    const target = new URL(`${base.origin}${prefix}${path}`);
    for (const [name, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) target.searchParams.set(name, String(value));
    }
    // Serialised once: every retry sends exactly these bytes, so a retried import keeps the
    // versions it expected and a retried submission keeps its request id.
    const payload = request.body === undefined ? undefined : Buffer.from(JSON.stringify(request.body), 'utf8');
    const headers: Record<string, string | number> = {
      accept: 'application/json',
      'user-agent': `llmwiki-cli/${options.cliVersion}`,
      ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': payload.length }),
      ...(authorized ? { authorization: `Bearer ${options.token}` } : {}),
    };

    for (let attempt = 0; ; attempt += 1) {
      let failure: CliError;
      let askedToWaitMs = 0;
      try {
        const reply = await exchange(target, method, headers, payload);
        if (reply.status >= 200 && reply.status < 300) {
          try {
            return JSON.parse(reply.text) as T;
          } catch {
            throw new CliError('bad_response', `${base.origin} sent a response that is not JSON; check the URL and any proxy in front of the server`);
          }
        }
        failure = toApiError(reply, base.origin);
        askedToWaitMs = Math.min(reply.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS);
      } catch (error) {
        if (error instanceof CliError) throw error;
        failure = transportFailure(error, base.origin);
      }

      const step = RETRY_DELAYS_MS[attempt];
      if (!failure.retryable) throw failure;
      if (step === undefined) {
        failure.hints.push(`Gave up after ${attempt + 1} attempts. Try again later.`);
        throw failure;
      }
      const delay = Math.max(step, askedToWaitMs);
      options.onRetry?.(failure, delay);
      await sleep(delay);
    }
  }

  async function fetchMeta(): Promise<MetaResponse> {
    let meta: MetaResponse;
    try {
      // No token here: nothing is disclosed to a host before it has shown itself to be an LLMWiki server.
      meta = await call<MetaResponse>('GET', '/meta', {}, false);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        throw new CliError('bad_response', `${options.baseUrl} does not look like an LLMWiki server: it has no ${API_PREFIX}/meta`);
      }
      throw error;
    }
    if (!isPlainObject(meta) || typeof meta.minCliVersion !== 'string' || typeof meta.serverVersion !== 'string') {
      throw new CliError('bad_response', `${options.baseUrl} does not look like an LLMWiki server: ${API_PREFIX}/meta has an unexpected shape`);
    }
    if (compareVersions(options.cliVersion, meta.minCliVersion) < 0) {
      throw new CliError(
        'cli_too_old',
        `this server needs llmwiki ${meta.minCliVersion} or newer, and this is ${options.cliVersion}. ` +
          'Upgrade the CLI (and reinstall the skill with "llmwiki skill install"), then try again',
        { details: { cliVersion: options.cliVersion, minCliVersion: meta.minCliVersion, serverVersion: meta.serverVersion } },
      );
    }
    return meta;
  }

  let firstContact: Promise<MetaResponse> | undefined;
  const meta = (): Promise<MetaResponse> => (firstContact ??= fetchMeta());

  return {
    async request<T>(method: string, path: string, request: RequestOptions = {}): Promise<T> {
      await meta();
      return call<T>(method, path, request, true);
    },
    meta,
    close: () => agent.destroy(),
  };
}
