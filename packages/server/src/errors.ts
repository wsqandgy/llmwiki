import { ERROR_STATUS, errorBody, type ErrorBody, type ErrorCode } from '@llmwiki/contracts';

/**
 * A failure the caller is meant to see. Services throw it; the HTTP layer turns it into a
 * response. Anything else that escapes a handler is reported as `internal` without details.
 */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }

  toBody(): ErrorBody {
    return errorBody(this.code, this.message, this.details);
  }
}

export function isApiError(error: unknown, code?: ErrorCode): error is ApiError {
  return error instanceof ApiError && (code === undefined || error.code === code);
}
