import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
  version: string;
};

export const CLI_VERSION: string = manifest.version;

function numericParts(version: string): number[] {
  // Pre-release and build suffixes are ignored: "1.2.0-rc.1" is treated as 1.2.0.
  const core = version.trim().replace(/^v/, '').split(/[-+]/)[0] ?? '';
  return core.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
export function compareVersions(a: string, b: string): number {
  const left = numericParts(a);
  const right = numericParts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
