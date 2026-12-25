const ERROR_STATUS = {
  validation_error: 400,
  invalid_credentials: 401,
  unauthorized: 401,
  token_expired: 401,
  payment_failed: 402,
  not_found: 404,
  event_not_found: 404,
  email_taken: 409,
  seat_not_found: 404,
  booking_not_found: 404,
  seat_taken: 409,
  already_has_hold: 409,
  hold_not_active: 409,
  payment_in_progress: 409,
  seat_lost: 409,
  booking_not_cancellable: 409,
  request_in_progress: 409,
  idempotency_mismatch: 422,
  rate_limited: 429,
  internal_error: 500,
  service_unavailable: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  // When set, the error handler sends a Retry-After header (05 section 1)
  readonly retryAfterSeconds: number | undefined;

  constructor(code: ErrorCode, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// The one error format of the API (05 section 1)
export function errorBody(err: AppError, correlationId: string) {
  return {
    error: {
      code: err.code,
      message: err.message,
      correlationId,
    },
  };
}
