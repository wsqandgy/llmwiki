import { RESERVED_SPACE_NAME } from '@llmwiki/contracts';

import { ApiError } from '../errors.ts';
import { isId } from '../ids.ts';

export type NameKind = 'space' | 'agent';

const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u;

/** The form names are stored and compared in. Never throws, so it is safe for lookups. */
export function foldName(raw: string): string {
  return raw.normalize('NFKC').trim().toLowerCase();
}

/** Validates a new space or agent name and returns its stored form. */
export function normalizeName(raw: string, kind: NameKind): string {
  const name = foldName(raw);
  if (!NAME_PATTERN.test(name)) {
    throw new ApiError(
      'invalid_request',
      `A ${kind} name must be 1 to 64 letters, digits, "_" or "-", and start with a letter or digit`,
    );
  }
  if (kind === 'space' && name === RESERVED_SPACE_NAME) {
    throw new ApiError('invalid_request', `"${RESERVED_SPACE_NAME}" is reserved and cannot be used as a space name`);
  }
  // Endpoints accept an id or a name in the same position; a name shaped like an id would be ambiguous.
  if (isId(name)) {
    throw new ApiError('invalid_request', `A ${kind} name must not look like an id`);
  }
  return name;
}
