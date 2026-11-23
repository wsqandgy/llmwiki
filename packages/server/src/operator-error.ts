/**
 * A failure whose message is written for the person running the server or the admin CLI:
 * a missing data directory, a second server on the same directory, an unsupported runtime.
 * The CLI prints it as `error: <message> (<code>)`.
 */
export type OperatorErrorCode =
  | 'unsupported_runtime'
  | 'invalid_data_dir'
  | 'invalid_backup'
  | 'not_initialized'
  | 'migrations_pending'
  | 'already_running'
  | 'socket_path_too_long'
  | 'socket_blocked'
  | 'listen_failed'
  | 'server_not_running'
  | 'admin_unreachable'
  | 'token_file'
  | 'input_file'
  | 'output_file';

export class OperatorError extends Error {
  readonly code: OperatorErrorCode;

  constructor(code: OperatorErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OperatorError';
    this.code = code;
  }
}

export function isOperatorError(error: unknown, code?: OperatorErrorCode): error is OperatorError {
  return error instanceof OperatorError && (code === undefined || error.code === code);
}
