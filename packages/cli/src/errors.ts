/** Wrong invocation, as opposed to an operation that was attempted and failed. Exits with 2. */
export class UsageError extends Error {}

export interface FailureInit {
  retryable?: boolean;
  details?: Record<string, unknown>;
  /** Shown under the error in text output, in place of a generic rendering of `details`. */
  detailLines?: readonly string[];
  /** What to do next. Text output only. */
  hints?: readonly string[];
}

/**
 * An operation that failed. Callers branch on `code`: the server's error codes pass through
 * unchanged, and failures found locally use these:
 *
 * config_missing, config_invalid, invalid_url, insecure_http, token_missing, token_invalid,
 * network_error, bad_response, cli_too_old, space_required, space_not_found, file_error,
 * invalid_utf8, import_failed, dir_not_empty, context_invalid, draft_invalid, notes_incomplete,
 * skill_missing, already_installed.
 */
export class CliError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;
  detailLines: readonly string[] | undefined;
  hints: string[];

  constructor(code: string, message: string, init: FailureInit = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.retryable = init.retryable ?? false;
    this.details = init.details;
    this.detailLines = init.detailLines;
    this.hints = [...(init.hints ?? [])];
  }
}

/** A non-2xx answer from the server, carrying what its error body said. */
export class ApiError extends CliError {
  readonly status: number;

  constructor(status: number, code: string, message: string, init: FailureInit = {}) {
    super(code, message, init);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function isApiError(error: unknown, code?: string): error is ApiError {
  return error instanceof ApiError && (code === undefined || error.code === code);
}

/** The shape printed on stderr with `--json`, and embedded in per-file reports. */
export interface ErrorJson {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export function toErrorJson(error: unknown): ErrorJson {
  if (error instanceof CliError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  if (error instanceof UsageError) return { code: 'usage', message: error.message, retryable: false };
  return { code: 'internal', message: error instanceof Error ? error.message : String(error), retryable: false };
}

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errnoOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}
