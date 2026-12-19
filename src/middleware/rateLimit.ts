import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';
import { countHit, ipKey, userKey } from '../services/rateLimit.service.js';

// At 500 requests per second, one warning per request would flood the log
// during a Redis outage. One warning every 5 seconds is enough.
const WARN_EVERY_MS = 5000;
let lastWarnAt = 0;

const currentSecond = (): number => Math.floor(Date.now() / 1000);

// D-10: if Redis cannot be reached, nobody is limited. A Redis restart must
// not turn every request into an error (NFR-10, NFR-12).
async function isOverLimit(key: string, limit: number): Promise<boolean> {
  try {
    return (await countHit(key)) > limit;
  } catch (err) {
    const now = Date.now();
    if (now - lastWarnAt >= WARN_EVERY_MS) {
      lastWarnAt = now;
      logger.warn(
        { reason: err instanceof Error ? err.message : String(err) },
        'rate limit: redis call failed, request let through',
      );
    }
    return false;
  }
}

// Runs first, before the body is read and before any token check.
export async function ipRateLimit(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const ip = req.ip ?? 'unknown';
  if (
    await isOverLimit(
      ipKey(ip, currentSecond()),
      config.RATE_LIMIT_IP_PER_SECOND,
    )
  ) {
    throw new AppError(
      'rate_limited',
      'Too many requests from this IP address. Try again in a second.',
      1,
    );
  }
  next();
}

// Must run AFTER requireAuth, because it needs req.user.
export async function userRateLimit(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new AppError('unauthorized', 'Missing user');

  if (
    await isOverLimit(
      userKey(userId, currentSecond()),
      config.RATE_LIMIT_USER_PER_SECOND,
    )
  ) {
    throw new AppError(
      'rate_limited',
      'Too many requests from this account. Try again in a second.',
      1,
    );
  }
  next();
}
