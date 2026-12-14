export type ToddleErrorCode =
  | 'auth'
  | 'code_timeout'
  | 'unexpected_response'
  | 'network'
  | 'timeout';

/**
 * A Toddle failure the parent can be told about. The message is only the code: Toddle
 * responses carry a child's school data and session tokens, so none of it may ride along
 * into logs, alerts or health-check pings.
 */
export class ToddleError extends Error {
  readonly code: ToddleErrorCode;

  constructor(code: ToddleErrorCode) {
    super(`Toddle ${code}`);
    this.name = 'ToddleError';
    this.code = code;
  }
}
