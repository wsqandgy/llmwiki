import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { CliError, reasonOf } from './errors.ts';

/**
 * Strict UTF-8: undefined when the bytes are not valid, instead of replacement characters.
 * A byte-order mark is dropped. `isUtf8` is used rather than a fatal `TextDecoder` because
 * the latter needs a Node build with full ICU.
 */
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  if (!isUtf8(bytes)) return undefined;
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Reads and parses a JSON file. `label` names the file in the error message. */
export function readJsonFile(path: string, label: string, code: string): unknown {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw new CliError(code, `cannot read ${label}: ${reasonOf(error)}`);
  }
  const text = decodeUtf8(bytes);
  if (text === undefined) throw new CliError(code, `${label} is not valid UTF-8`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new CliError(code, `${label} is not valid JSON: ${reasonOf(error)}`);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
