import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
  version: string;
};

export const SERVER_VERSION: string = manifest.version;

/** Oldest CLI this server still accepts. Raise it when a release breaks older clients. */
export const MIN_CLI_VERSION = '0.1.0';
