import type { CliIo } from './io.ts';

export const OPTIONS = {
  url: { type: 'string' },
  space: { type: 'string' },
  'insecure-http': { type: 'boolean' },
  'token-file': { type: 'string' },
  'token-stdin': { type: 'boolean' },
  path: { type: 'string' },
  id: { type: 'string' },
  rev: { type: 'string' },
  out: { type: 'string' },
  limit: { type: 'string' },
  kind: { type: 'string' },
  'raw-id': { type: 'string', multiple: true },
  'raw-path': { type: 'string', multiple: true },
  'wiki-id': { type: 'string', multiple: true },
  'rebuild-wiki': { type: 'string' },
  context: { type: 'string' },
  draft: { type: 'string' },
  // An option of its own, not the negation of one: nothing else here can be negated.
  'no-read-back': { type: 'boolean' },
  tag: { type: 'string', multiple: true },
  type: { type: 'string' },
  wiki: { type: 'string' },
  focus: { type: 'string' },
  depth: { type: 'string' },
  edges: { type: 'string' },
  format: { type: 'string' },
  agent: { type: 'string' },
  dir: { type: 'string' },
  force: { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
} as const;

export type OptionName = keyof typeof OPTIONS;

export type OptionValues = {
  [K in OptionName]?: (typeof OPTIONS)[K] extends { multiple: true }
    ? string[]
    : (typeof OPTIONS)[K]['type'] extends 'boolean'
      ? boolean
      : string;
};

export interface Invocation {
  /** Positional arguments after the command words, already checked for count. */
  args: readonly string[];
  options: OptionValues;
  io: CliIo;
  /** Run when the command ends, whatever the outcome: closes connections. */
  cleanup: Array<() => void>;
}

export interface CommandSpec {
  path: readonly string[];
  args: readonly string[];
  /** Name of a trailing argument that may repeat, and must appear at least once. */
  rest?: string;
  options: readonly OptionName[];
  run(invocation: Invocation): Promise<number>;
}

/** Options of every command that talks to the server. */
export const SERVER_OPTIONS = ['url', 'insecure-http'] as const satisfies readonly OptionName[];

/** Options of every command that works inside one space. */
export const SPACE_OPTIONS = [...SERVER_OPTIONS, 'space'] as const satisfies readonly OptionName[];
