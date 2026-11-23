/**
 * Error vocabulary.
 *
 * seq.design already publishes a stable `error.code` set, so this mirrors it
 * rather than inventing a parallel one. Callers branch on `code`, never on
 * message text, and `retry` says whether repeating the call unattended can
 * possibly help.
 *
 * The one addition is `indeterminate`: the call may already have taken effect
 * (and billed) even though it failed. Never retry one of those.
 */

export type ErrorCode =
  | 'bad_request'
  | 'invalid_params'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'payment_required'
  | 'budget_exceeded'
  | 'not_implemented'
  | 'unavailable'
  | 'internal'
  | 'indeterminate';

const RETRYABLE = new Set<ErrorCode>(['rate_limited', 'unavailable']);

export interface ToolFailure {
  code: ErrorCode;
  message: string;
  /** True only when repeating the call unattended may succeed. */
  retry: boolean;
  /** Machine-readable specifics: limits, actual values, offending fields. */
  details?: Record<string, unknown>;
  /** HTTP status, when the failure came from upstream. */
  status?: number;
}

export class ToolError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  readonly status?: number;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>, status?: number) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }

  get retry(): boolean {
    return RETRYABLE.has(this.code);
  }

  toFailure(): ToolFailure {
    return {
      code: this.code,
      message: this.message,
      retry: this.retry,
      ...(this.details && { details: this.details }),
      ...(this.status && { status: this.status }),
    };
  }
}

/**
 * A cap that was exceeded. Always names the limit AND the actual value, so the
 * caller can decide rather than guess — never silently truncate to fit.
 */
export function capExceeded(what: string, actual: number, max: number, extra?: Record<string, unknown>): ToolError {
  return new ToolError(
    'invalid_params',
    `${what} is ${actual.toLocaleString()}, over the limit of ${max.toLocaleString()}.`,
    { actual, max, ...extra },
  );
}

/** Map an unrecognized upstream status onto the closest stable code. */
export function codeForStatus(status: number): ErrorCode {
  if (status === 400) return 'bad_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 402) return 'payment_required';
  if (status === 429) return 'rate_limited';
  if (status === 501) return 'not_implemented';
  if (status >= 500) return 'unavailable';
  return 'internal';
}
