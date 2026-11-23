import { randomBytes } from 'node:crypto';

/** Crockford base32, lower case: no i, l, o or u, so ids survive being read aloud or retyped. */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

const ID_PREFIXES = {
  space: 's',
  agent: 'a',
  credential: 'c',
  raw: 'r',
  wiki: 'w',
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

/**
 * Opaque public id such as `r_3kq8x0v9m2ha7c1t`: a kind prefix plus 80 random bits.
 * Ids carry no meaning and no ordering; nothing may be inferred from them.
 */
export function newId(kind: IdKind): string {
  const bytes = randomBytes(10);
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return `${ID_PREFIXES[kind]}_${out}`;
}

const ID_PATTERN = /^[sacrw]_[0-9a-hjkmnp-tv-z]{16}$/;

export function isId(value: string, kind?: IdKind): boolean {
  return ID_PATTERN.test(value) && (kind === undefined || value.startsWith(`${ID_PREFIXES[kind]}_`));
}
