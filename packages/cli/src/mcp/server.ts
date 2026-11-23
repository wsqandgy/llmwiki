import { isPlainObject } from '../files.ts';

/**
 * A Model Context Protocol server over newline-delimited JSON-RPC 2.0, written against the
 * specification at https://modelcontextprotocol.io/specification. It knows nothing about
 * LLMWiki: the tools and what they do come in through `McpHost`.
 *
 * Two generations of the protocol are served side by side, as the specification allows
 * ("dual-era"). Revision 2026-07-28 has no handshake: every request names its version in
 * `params._meta` and is answered on its own. Earlier revisions open with `initialize`, and
 * what that agrees on holds for the rest of the process.
 */

/** The revision in which every request states its own version. */
export const STATELESS_VERSION = '2026-07-28';

/** The revisions that open with `initialize`, newest first. */
export const HANDSHAKE_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const SUPPORTED_VERSIONS: readonly string[] = [STATELESS_VERSION, ...HANDSHAKE_VERSIONS];

// A revision is a date, so comparing the strings compares the revisions.
/** Tools carry `annotations` from this revision on. */
const ANNOTATIONS_SINCE = '2025-03-26';
/** Tools carry a `title`, and results `structuredContent`, from this revision on. */
const STRUCTURED_SINCE = '2025-06-18';
/** The one revision in which several messages may arrive as a JSON array. */
const BATCH_VERSION = '2025-03-26';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
/** Defined by the protocol, not by JSON-RPC: the answer to a version named in `_meta` that is not served. */
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';

/** A message of this size is far beyond any tool call; reading on would only fill memory. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

/** How long a client may keep the tool list: it only changes when the program is replaced. */
const LIST_TTL_MS = 300_000;

/** Tool calls answered at the same time; the rest wait their turn. */
const MAX_CONCURRENT_CALLS = 8;

// ---- What the server is given ----

export interface ToolDescriptor {
  name: string;
  /** For people: shown where a client lists its tools. */
  title: string;
  /** For the model: what the tool returns and when to use it. */
  description: string;
  /** A JSON Schema whose root is `"type": "object"`. */
  inputSchema: object;
  annotations: object;
}

/**
 * What a tool call came to. A failure is something the model can act on, in words: it is
 * sent as a result marked `isError`, never as a protocol error.
 */
export type ToolOutcome = { ok: true; value: object } | { ok: false; text: string };

export interface McpHost {
  info: { name: string; version: string };
  /** Sent to the client once, for the model: how to use this server. */
  instructions: string;
  tools: readonly ToolDescriptor[];
  /** Runs one of `tools`. `args` is an object and nothing more has been checked. */
  call(name: string, args: Record<string, unknown>): Promise<ToolOutcome>;
  /** Diagnostics. They go wherever the transport keeps them apart from the protocol. */
  log(text: string): void;
}

// ---- Lines ----

/** Stands for a line longer than the limit, whose bytes were dropped as they arrived. */
export const OVERSIZED = Symbol('oversized line');

export type Line = string | typeof OVERSIZED;

/** Splits a byte stream into lines without ever holding more than `maxBytes` of one. */
export async function* readLines(chunks: AsyncIterable<Buffer | string>, maxBytes: number = MAX_LINE_BYTES): AsyncGenerator<Line> {
  let parts: Buffer[] = [];
  let size = 0;
  let oversized = false;
  for await (const chunk of chunks) {
    let rest = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    for (;;) {
      const end = rest.indexOf(0x0a);
      const piece = end === -1 ? rest : rest.subarray(0, end);
      if (!oversized && size + piece.length > maxBytes) {
        oversized = true;
        parts = [];
      }
      if (!oversized) {
        parts.push(piece);
        size += piece.length;
      }
      if (end === -1) break;
      yield oversized ? OVERSIZED : Buffer.concat(parts, size).toString('utf8');
      parts = [];
      size = 0;
      oversized = false;
      rest = rest.subarray(end + 1);
    }
  }
  // A last message without a line break still counts: a pipe may end that way.
  if (oversized) yield OVERSIZED;
  else if (size > 0) yield Buffer.concat(parts, size).toString('utf8');
}

// ---- Messages ----

type RequestId = string | number;

class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function invalidParams(message: string): RpcError {
  return new RpcError(INVALID_PARAMS, `Invalid params: ${message}`);
}

/** A name the client sent, short enough to repeat in an error. */
function shown(name: string): string {
  return name.length > 80 ? `${name.slice(0, 80)}...` : name;
}

function methodNotFound(method: string): RpcError {
  return new RpcError(METHOD_NOT_FOUND, `Method not found: ${shown(method)}`);
}

/** An error response. The id is left out when the message was too broken to read one from. */
function failure(id: RequestId | undefined, error: RpcError): object {
  return {
    jsonrpc: '2.0',
    ...(id === undefined ? {} : { id }),
    error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) },
  };
}

/** Where an unexpected error came from. Its message is left out: it may quote what was being handled. */
function origin(error: unknown): string {
  if (!(error instanceof Error)) return 'a value that is not an error was thrown';
  const frame = error.stack
    ?.split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('at '));
  return frame === undefined ? error.name : `${error.name} ${frame}`;
}

interface Ticket {
  cancelled: boolean;
}

interface Connection {
  host: McpHost;
  /** The revision `initialize` agreed on, for requests that do not state one themselves. */
  handshake: string | undefined;
  /** Requests being worked on, so that a cancellation finds its target. */
  inFlight: Map<RequestId, Ticket>;
  limit<T>(run: () => Promise<T>): Promise<T>;
}

/** Lets `max` jobs run at once. A finished job hands its place straight to the one waiting longest. */
function limiter(max: number): Connection['limit'] {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (run) => {
    if (running < max) running += 1;
    else await new Promise<void>((start) => waiting.push(start));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

interface Incoming {
  /** Absent on a notification. */
  id: RequestId | undefined;
  method: string;
  params: unknown;
}

/** The parts of a request or notification, or undefined for a message that asks for nothing. */
function readEnvelope(message: unknown): Incoming | undefined {
  if (!isPlainObject(message) || message['jsonrpc'] !== '2.0') {
    throw new RpcError(INVALID_REQUEST, 'Invalid request: a message is a JSON object with "jsonrpc": "2.0"');
  }
  const { id, method } = message;
  if (typeof method !== 'string') {
    // A response to a request this server never made. Answering it could start a loop.
    if ('result' in message || 'error' in message) return undefined;
    throw new RpcError(INVALID_REQUEST, 'Invalid request: "method" must be a string');
  }
  if (id !== undefined && typeof id !== 'string' && typeof id !== 'number') {
    throw new RpcError(INVALID_REQUEST, 'Invalid request: "id" must be a string or a number');
  }
  return { id, method, params: message['params'] };
}

/** The `_meta` of a request that states its own revision, as only 2026-07-28 requests do. */
function statedMeta(params: Record<string, unknown>): Record<string, unknown> | undefined {
  const meta = params['_meta'];
  return isPlainObject(meta) && (VERSION_KEY in meta || CAPABILITIES_KEY in meta) ? meta : undefined;
}

/** The revision one request is answered in: the one it states, or else the one `initialize` agreed on. */
function revisionOf(connection: Connection, params: Record<string, unknown>): string {
  const meta = statedMeta(params);
  if (meta === undefined) {
    if (connection.handshake === undefined) {
      throw invalidParams(
        `the request names no protocol version. Send "initialize" first, or put "${VERSION_KEY}" and "${CAPABILITIES_KEY}" into params._meta`,
      );
    }
    return connection.handshake;
  }
  const requested = meta[VERSION_KEY];
  if (typeof requested !== 'string') throw invalidParams(`params._meta needs "${VERSION_KEY}", a string`);
  if (requested !== STATELESS_VERSION) {
    throw new RpcError(
      UNSUPPORTED_PROTOCOL_VERSION,
      HANDSHAKE_VERSIONS.includes(requested)
        ? `Unsupported protocol version: ${requested} is agreed on with "initialize"; a request can only name ${STATELESS_VERSION} in params._meta`
        : 'Unsupported protocol version',
      { supported: SUPPORTED_VERSIONS, requested },
    );
  }
  if (!isPlainObject(meta[CAPABILITIES_KEY])) throw invalidParams(`params._meta needs "${CAPABILITIES_KEY}", an object`);
  return STATELESS_VERSION;
}

/** A 2026-07-28 result says that it is complete and who sent it. Earlier revisions know neither field. */
function finish(host: McpHost, revision: string, result: object, cacheable: boolean = false): object {
  if (revision !== STATELESS_VERSION) return result;
  return {
    resultType: 'complete',
    ...result,
    // The same for every caller, so anyone may keep it.
    ...(cacheable ? { ttlMs: LIST_TTL_MS, cacheScope: 'public' } : {}),
    _meta: { [SERVER_INFO_KEY]: host.info },
  };
}

const CAPABILITIES = { tools: {} };

function initialize(connection: Connection, params: Record<string, unknown>): object {
  const requested = params['protocolVersion'];
  if (typeof requested !== 'string') throw invalidParams('"protocolVersion" must be a string');
  // The client's version when it is one of ours, otherwise our newest; the client decides whether it can go on.
  const version = HANDSHAKE_VERSIONS.includes(requested) ? requested : HANDSHAKE_VERSIONS[0]!;
  connection.handshake = version;
  const { host } = connection;
  return { protocolVersion: version, capabilities: CAPABILITIES, serverInfo: host.info, instructions: host.instructions };
}

function describeTool(tool: ToolDescriptor, revision: string): object {
  return {
    name: tool.name,
    ...(revision >= STRUCTURED_SINCE ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(revision >= ANNOTATIONS_SINCE ? { annotations: tool.annotations } : {}),
  };
}

function toolResult(outcome: ToolOutcome, revision: string): object {
  if (!outcome.ok) return { content: [{ type: 'text', text: outcome.text }], isError: true };
  return {
    // The same value twice: clients older than `structuredContent` read the text.
    content: [{ type: 'text', text: JSON.stringify(outcome.value, null, 2) }],
    ...(revision >= STRUCTURED_SINCE ? { structuredContent: outcome.value } : {}),
  };
}

function invoke(connection: Connection, params: Record<string, unknown>, ticket: Ticket): Promise<object> {
  const { host } = connection;
  const revision = revisionOf(connection, params);
  const name = params['name'];
  if (typeof name !== 'string') throw invalidParams('"name" must be a string');
  const args = params['arguments'] ?? {};
  if (!isPlainObject(args)) throw invalidParams('"arguments" must be an object');
  if (!host.tools.some((tool) => tool.name === name)) throw new RpcError(INVALID_PARAMS, `Unknown tool: ${shown(name)}`);
  return connection.limit(async () => {
    // Cancelled while it waited its turn: nobody reads the answer, so the work is not done.
    if (ticket.cancelled) return {};
    return finish(host, revision, toolResult(await host.call(name, args), revision));
  });
}

/**
 * The result of one request. Everything a request decides from the state of the connection
 * is decided before this returns, so requests take effect in the order they arrived even
 * though their answers may not.
 */
function route(connection: Connection, method: string, params: Record<string, unknown>, ticket: Ticket): object | Promise<object> {
  const { host } = connection;
  switch (method) {
    case 'initialize':
      return initialize(connection, params);
    case 'ping':
      // Allowed before `initialize`, and gone from the revision that states its version per request.
      if (statedMeta(params) !== undefined) throw methodNotFound(method);
      return {};
    case 'server/discover': {
      if (statedMeta(params) === undefined && connection.handshake !== undefined) throw methodNotFound(method);
      const revision = revisionOf(connection, params);
      return finish(host, revision, { supportedVersions: SUPPORTED_VERSIONS, capabilities: CAPABILITIES, instructions: host.instructions }, true);
    }
    case 'tools/list': {
      const revision = revisionOf(connection, params);
      // The list is one page, so no cursor was ever handed out. Some clients send null for "none".
      const cursor = params['cursor'];
      if (cursor !== undefined && cursor !== null) throw invalidParams('unknown cursor; the tool list is a single page');
      return finish(host, revision, { tools: host.tools.map((tool) => describeTool(tool, revision)) }, true);
    }
    case 'tools/call':
      return invoke(connection, params, ticket);
    default:
      throw methodNotFound(method);
  }
}

function cancel(connection: Connection, params: unknown): void {
  const id = isPlainObject(params) ? params['requestId'] : undefined;
  const ticket = typeof id === 'string' || typeof id === 'number' ? connection.inFlight.get(id) : undefined;
  if (ticket) ticket.cancelled = true;
}

/** Answers one message. Resolves to the response, or to undefined when none is due. Never rejects. */
async function answer(connection: Connection, message: unknown): Promise<object | undefined> {
  const rawId = isPlainObject(message) ? message['id'] : undefined;
  const id = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : undefined;
  const ticket: Ticket = { cancelled: false };
  try {
    const incoming = readEnvelope(message);
    if (incoming === undefined) return undefined;
    if (incoming.id === undefined) {
      // A notification is never answered, whatever it says. Only a cancellation has an effect here.
      if (incoming.method === 'notifications/cancelled') cancel(connection, incoming.params);
      return undefined;
    }
    const params = incoming.params ?? {};
    if (!isPlainObject(params)) throw invalidParams('"params" must be an object');
    connection.inFlight.set(incoming.id, ticket);
    const result = await route(connection, incoming.method, params, ticket);
    return ticket.cancelled ? undefined : { jsonrpc: '2.0', id: incoming.id, result };
  } catch (error) {
    if (ticket.cancelled) return undefined;
    if (error instanceof RpcError) return failure(id, error);
    connection.host.log(`mcp: internal error while answering a request: ${origin(error)}`);
    return failure(id, new RpcError(INTERNAL_ERROR, 'Internal error'));
  } finally {
    if (id !== undefined && connection.inFlight.get(id) === ticket) connection.inFlight.delete(id);
  }
}

/** One parsed line: a message, or in the one revision that has them, a batch of messages. */
async function receive(connection: Connection, message: unknown): Promise<unknown> {
  if (!Array.isArray(message)) return answer(connection, message);
  if (connection.handshake !== BATCH_VERSION || message.length === 0) {
    return failure(undefined, new RpcError(INVALID_REQUEST, `Invalid request: only protocol revision ${BATCH_VERSION} has batches, and none is empty`));
  }
  const replies = (await Promise.all(message.map((item) => answer(connection, item)))).filter((reply) => reply !== undefined);
  return replies.length === 0 ? undefined : replies;
}

/**
 * A message as the single line the transport requires. JSON.stringify leaves no raw line
 * feed in its output, but it does leave the three other characters that some readers end a
 * line at. They can only occur inside strings, where an escape means the same.
 */
function oneLine(message: unknown): string {
  return JSON.stringify(message).replace(/[\u0085\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * Serves one client until `lines` ends, then waits for the answers still being worked on.
 * `write` receives one complete message at a time, without a line break. Requests are
 * answered as they finish, not in the order they arrived.
 */
export async function serve(lines: AsyncIterable<Line>, write: (line: string) => void, host: McpHost): Promise<void> {
  const connection: Connection = { host, handshake: undefined, inFlight: new Map(), limit: limiter(MAX_CONCURRENT_CALLS) };
  const pending = new Set<Promise<void>>();
  const send = (message: unknown): void => write(oneLine(message));

  for await (const line of lines) {
    if (line === OVERSIZED) {
      host.log(`mcp: dropped a message longer than ${MAX_LINE_BYTES} bytes`);
      send(failure(undefined, new RpcError(INVALID_REQUEST, `Invalid request: a message may be at most ${MAX_LINE_BYTES} bytes long`)));
      continue;
    }
    if (line.trim() === '') continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      host.log('mcp: dropped a line that is not valid JSON');
      send(failure(undefined, new RpcError(PARSE_ERROR, 'Parse error: the line is not valid JSON')));
      continue;
    }
    const work: Promise<void> = receive(connection, message)
      .then((reply) => {
        if (reply !== undefined) send(reply);
      })
      .catch((error: unknown) => host.log(`mcp: could not send a response: ${origin(error)}`))
      .finally(() => pending.delete(work));
    pending.add(work);
  }
  await Promise.all(pending);
}
