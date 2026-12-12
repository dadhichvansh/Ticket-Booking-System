import type { ErrorRequestHandler } from 'express';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';

function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;

  if (typeof err === 'object' && err !== null && 'type' in err) {
    if (err.type === 'entity.parse.failed') {
      return new AppError('validation_error', 'Invalid JSON');
    }
    if (err.type === 'entity.too.large') {
      return new AppError('validation_error', 'Request body too large');
    }
  }

  return new AppError('internal_error', 'Something went wrong');
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const appErr = toAppError(err);

  // service_unavailable is an expected answer during a Redis outage. The real
  // reason is already logged where it happened, so no stack trace here.
  if (appErr.status >= 500 && appErr.code !== 'service_unavailable') {
    logger.error({ err }, 'request failed'); // full detail, log only
  } else {
    logger.warn({ code: appErr.code }, 'request rejected');
  }

  if (appErr.retryAfterSeconds !== undefined) {
    res.set('Retry-After', String(appErr.retryAfterSeconds));
  }

  res.status(appErr.status).json({
    error: {
      code: appErr.code,
      message: appErr.message,
      correlationId: req.correlationId,
    },
  });
};
