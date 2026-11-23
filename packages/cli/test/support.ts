import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';

import { ERROR_STATUS, errorBody, type ErrorCode, type MetaResponse, type RulesConfig } from '@llmwiki/contracts';

import type { StoredConfig } from '../src/config.ts';
import { main, type CliIo, type CliStdin } from '../src/main.ts';

/** A throwaway home and config location. Nothing a test does may reach the real ones. */
export interface Sandbox {
  root: string;
  home: string;
  configPath: string;
  /** The environment every run starts from: the config path inside the sandbox and nothing else. */
  env: Record<string, string>;
  path(...segments: string[]): string;
  /** Writes a file below the sandbox root, creating directories, and returns its absolute path. */
  write(relative: string, content: string | Uint8Array): string;
  saveLogin(config: StoredConfig): void;
  remove(): void;
}

export function makeSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'lwc-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const configPath = join(root, 'config', 'config.json');
  const sandbox: Sandbox = {
    root,
    home,
    configPath,
    env: { LLMWIKI_CONFIG: configPath },
    path: (...segments) => join(root, ...segments),
    write(relative, content) {
      const file = join(root, ...relative.split('/'));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    },
    saveLogin(config) {
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, JSON.stringify(config));
    },
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
  return sandbox;
}

export function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

export interface RunOptions {
  /** Added to the sandbox environment. */
  env?: Record<string, string>;
  /** Text piped to standard input, or `tty` for a terminal nobody types at. Default: no standard input at all. */
  stdin?: { text: string } | 'tty';
  platform?: NodeJS.Platform;
  skillSourceDir?: string;
  now?: () => Date;
  /** Told about every wait the retry logic asks for, in place of the time passing. */
  onSleep?: (ms: number) => void;
}

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
  /** Every wait the retry logic asked for, in milliseconds. Nothing actually sleeps. */
  sleeps: number[];
}

function stdinOf(option: RunOptions['stdin']): CliStdin | undefined {
  if (option === undefined) return undefined;
  if (option === 'tty') return Object.assign(Readable.from([]), { isTTY: true });
  return Object.assign(Readable.from([option.text]), { isTTY: false });
}

/** Runs the CLI in-process, the way `bin.ts` does, with everything it touches inside the sandbox. */
export async function run(sandbox: Sandbox, argv: string[], options: RunOptions = {}): Promise<Run> {
  let stdout = '';
  let stderr = '';
  const sleeps: number[] = [];
  const stdin = stdinOf(options.stdin);
  const io: CliIo = {
    stdout: { write: (text: string) => void (stdout += text) },
    stderr: { write: (text: string) => void (stderr += text) },
    env: { ...sandbox.env, ...options.env },
    homeDir: sandbox.home,
    platform: options.platform ?? process.platform,
    sleep: async (ms) => {
      sleeps.push(ms);
      options.onSleep?.(ms);
    },
    ...(stdin === undefined ? {} : { stdin }),
    ...(options.skillSourceDir === undefined ? {} : { skillSourceDir: options.skillSourceDir }),
    ...(options.now === undefined ? {} : { now: options.now }),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr, sleeps };
}

// ---- A fake server that follows the contract ----

export interface Recorded {
  method: string;
  /** Path with query string, exactly as sent. */
  url: string;
  pathname: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  /** The request body, byte for byte. */
  raw: Buffer;
  /** The body parsed as JSON, or undefined. */
  json: any;
}

export type FakeReply =
  | { status?: number; body: unknown; headers?: Record<string, string> }
  | { status: number; text: string; headers?: Record<string, string> }
  /** Closes the connection without answering. */
  | 'drop';

export type FakeHandler = (request: Recorded) => FakeReply | undefined | Promise<FakeReply | undefined>;

export interface FakeServer {
  url: string;
  /** Every request received, the version check included. */
  requests: Recorded[];
  /** Requests other than the version check. */
  calls(): Recorded[];
  close(): Promise<void>;
}

export const META: MetaResponse = { serverVersion: '0.0.0', minCliVersion: '0.0.0', capabilities: ['tags', 'relations', 'graph'] };

/** An error reply as the real server would send it. */
export function failure(code: ErrorCode, message: string, details?: Record<string, unknown>): FakeReply {
  return { status: ERROR_STATUS[code], body: errorBody(code, message, details) };
}

/**
 * Starts an HTTP server on a loopback port. `handler` sees every request; where it returns
 * undefined the version check is answered with `META` and anything else with 404.
 */
export async function startFakeServer(handler: FakeHandler = () => undefined): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(request.url ?? '/', 'http://localhost');
      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        json = undefined;
      }
      const recorded: Recorded = {
        method: request.method ?? 'GET',
        url: request.url ?? '/',
        pathname: url.pathname,
        query: url.searchParams,
        headers: request.headers,
        raw,
        json,
      };
      requests.push(recorded);
      Promise.resolve(handler(recorded))
        .then((reply) => {
          const answer: FakeReply =
            reply ??
            (recorded.pathname === '/api/v1/meta' ? { body: META } : failure('not_found', 'No such endpoint'));
          if (answer === 'drop') {
            request.socket.destroy();
            return;
          }
          if ('text' in answer) {
            response.writeHead(answer.status, { 'content-type': 'text/html', ...answer.headers });
            response.end(answer.text);
            return;
          }
          response.writeHead(answer.status ?? 200, { 'content-type': 'application/json; charset=utf-8', ...answer.headers });
          response.end(JSON.stringify(answer.body));
        })
        .catch((error: unknown) => {
          response.writeHead(500, { 'content-type': 'text/plain' });
          response.end(String(error));
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    calls: () => requests.filter((request) => request.pathname !== '/api/v1/meta'),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const TOKEN = 'lwk_test-token-that-is-not-real-0123456789abcdef';
export const SPACE_ID = 's_0000000000000001';
export const OTHER_SPACE_ID = 's_0000000000000002';

/** A rules configuration as a compile context carries it. */
export const RULES: RulesConfig = {
  rulesVersion: 'default-v1',
  types: ['source_summary', 'concept', 'entity', 'comparison', 'strategy', 'manual'],
  entityTypes: ['system', 'module', 'api', 'metric', 'table', 'role', 'workflow', 'document'],
  evidence: {
    requiredFor: ['strategy'],
    values: {
      verified: { zh: '已验证', en: 'Verified' },
      in_use: { zh: '在用', en: 'In use' },
      proposed: { zh: '建议（未验证）', en: 'Proposed' },
    },
  },
  relations: {
    types: { depends_on: { zh: '依赖', en: 'depends on' }, uses: { zh: '使用', en: 'uses' }, similar_to: { zh: '相似', en: 'is similar to' } },
    symmetric: ['similar_to'],
    maxPerEntry: 20,
  },
  draft: { maxOperations: 5, maxSourceSummary: 1 },
  longSource: { singleModeMaxTokens: 24000, chunkTokenTarget: 12000, requireChunkNotes: true },
  checks: {
    shrink: { minPreviousChars: 400, ratio: 0.5, skipOnRebuild: true },
    operationBodyMinChars: { hard: 20, withTemplateOnly: 40 },
    placeholderBody: { sourceMinChars: 800, draftBodyMinChars: 200 },
    scaffoldMarkers: [],
    numericFactCoverage: { minSourceFacts: 20, errorRatio: 0.05, errorMaxCovered: 10, warningRatio: 0.15 },
    sectionCoverage: {
      minOwnTerms: 10,
      minCoveredShare: 0.25,
      errorMinSections: 4,
      errorMissingSections: 2,
      errorMissingShare: 0.3,
      errorAppliesTo: 'source_summary',
    },
    placeholders: { terms: ['TODO'], skipCode: true, standaloneOnly: true },
    duplicate: { exactFields: ['title', 'aliases'], similarSameType: 0.7 },
    titleSummaryLimits: { titleMaxChars: 60, summaryMaxChars: 80 },
  },
};
