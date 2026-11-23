import { isPlainObject } from './files.ts';

/** Standard input as `login` needs it: something to read, and whether a person is typing. */
export interface CliStdin extends AsyncIterable<Buffer | string> {
  isTTY?: boolean | undefined;
}

/**
 * Everything a command touches outside its arguments. The defaults are the real process;
 * tests replace all of it, so that nothing reads or writes the real home directory.
 */
export interface CliIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  env: Readonly<Record<string, string | undefined>>;
  /** Absent means there is nothing to read. */
  stdin?: CliStdin;
  /** Waits between retries. */
  sleep?: (ms: number) => Promise<void>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  now?: () => Date;
  /** The skill directory shipped with the CLI. */
  skillSourceDir?: string;
}

export function out(io: CliIo, text: string): void {
  io.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

export function err(io: CliIo, text: string): void {
  io.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
}

export function printJson(io: CliIo, value: unknown): void {
  out(io, JSON.stringify(value, null, 2));
}

export function table(headers: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => (row[index] ?? '').length)));
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join('  ')
      .trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

export function indent(text: string, spaces: number): string[] {
  const pad = ' '.repeat(spaces);
  return text.split('\n').map((line) => (line === '' ? '' : `${pad}${line}`));
}

export function count(n: number, singular: string, plural: string = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

function inline(value: unknown): string {
  if (typeof value === 'string') return value;
  if (isPlainObject(value)) {
    return Object.entries(value)
      .map(([key, item]) => `${key}=${typeof item === 'string' ? item : JSON.stringify(item)}`)
      .join(', ');
  }
  return JSON.stringify(value) ?? String(value);
}

/** Shows whatever the server put into the `details` of an error without knowing its shape in advance. */
export function describeDetails(details: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(details)) {
    if (Array.isArray(value) && value.length > 0 && value.every(isPlainObject)) {
      lines.push(`${key}:`, ...value.map((item) => `  - ${inline(item)}`));
    } else if (Array.isArray(value)) {
      lines.push(`${key}: ${value.map(inline).join(', ')}`);
    } else {
      lines.push(`${key}: ${inline(value)}`);
    }
  }
  return lines;
}
