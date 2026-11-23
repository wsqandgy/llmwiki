/**
 * Error codes are part of the public contract: the CLI and Skill branch on `code`,
 * never on the human-readable message.
 */
export const ERROR_CODES = [
  // 400
  'invalid_request',
  // 401
  'unauthenticated',
  // 403
  'forbidden',
  // 404
  'not_found',
  // 409
  'conflict',
  'version_conflict',
  'target_not_in_context',
  'rules_changed',
  'slug_conflict',
  'possible_duplicate',
  'idempotency_conflict',
  // 413
  'payload_too_large',
  'quota_exceeded',
  // 422
  'content_rejected',
  'markdown_shrink_rejected',
  'sources_empty',
  // 429
  'rate_limited',
  // 500
  'internal',
  // 503
  'busy',
  'maintenance',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** HTTP status for each error code. Kept here so server and CLI cannot drift apart. */
export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  invalid_request: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  version_conflict: 409,
  target_not_in_context: 409,
  rules_changed: 409,
  slug_conflict: 409,
  possible_duplicate: 409,
  idempotency_conflict: 409,
  payload_too_large: 413,
  quota_exceeded: 413,
  content_rejected: 422,
  markdown_shrink_rejected: 422,
  sources_empty: 422,
  rate_limited: 429,
  internal: 500,
  busy: 503,
  maintenance: 503,
};

/** Codes a client may retry unchanged after backing off. */
export const RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set(['rate_limited', 'busy', 'maintenance']);

/** Body of every non-2xx response. */
export interface ErrorBody {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  /** Optional structured context, e.g. duplicate candidates or the conflicting object. */
  details?: Record<string, unknown>;
}

export function errorBody(code: ErrorCode, message: string, details?: Record<string, unknown>): ErrorBody {
  return { code, message, retryable: RETRYABLE_CODES.has(code), ...(details ? { details } : {}) };
}
