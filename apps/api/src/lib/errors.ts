/** Error codes are part of the API contract; the web app switches on them. */
export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'NOT_FOUND'
  | 'SLOT_FULL'
  | 'SLOT_IN_PAST'
  | 'ALREADY_BOOKED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'LINK_INVALID'
  | 'LINK_EXPIRED'
  | 'INVALID_TRANSITION'
  | 'TOO_LATE'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'RATE_LIMITED'
  | 'BOOKING_LIMIT'
  | 'SLOT_CLOSED'
  | 'TOO_EARLY';

const STATUS: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  NOT_FOUND: 404,
  SLOT_FULL: 409,
  SLOT_IN_PAST: 409,
  ALREADY_BOOKED: 409,
  IDEMPOTENCY_KEY_REUSED: 422,
  LINK_INVALID: 404,
  LINK_EXPIRED: 410,
  INVALID_TRANSITION: 409,
  TOO_LATE: 409,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  RATE_LIMITED: 429,
  BOOKING_LIMIT: 409,
  SLOT_CLOSED: 409,
  TOO_EARLY: 409,
};

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}
