import { query } from '../db.js';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';
import { ensureBooted } from './bootMarker.service.js';
import {
  getHold,
  releaseHold,
  takeHold,
} from './holdStore.service.js';
import { seatBelongsToEvent } from './seatCatalog.service.js';

export type HoldView = {
  eventId: string;
  seatId: string;
  expiresAt: string;
  expiresInSeconds: number;
};

export type CreateHoldResult = { created: boolean; hold: HoldView };

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Any failure of a Redis call becomes 503 (05 section 9). The reason is
// logged. Failing closed is safe: no hold is granted without Redis.
async function orUnavailable<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    logger.warn({ reason: reasonOf(err) }, 'hold: redis call failed');
    throw new AppError(
      'service_unavailable',
      'Seat holds are temporarily unavailable. Try again shortly.',
      2,
    );
  }
}

function toView(
  eventId: string,
  seatId: string,
  expiresInSeconds: number,
): HoldView {
  return {
    eventId,
    seatId,
    expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
    expiresInSeconds,
  };
}

// If Redis is down here, the hold expires by itself and the D-13 check
// below stops anyone from holding this seat meanwhile (05 section 9).
async function releaseQuietly(
  userId: string,
  eventId: string,
  seatId: string,
): Promise<void> {
  try {
    await releaseHold(userId, eventId, seatId);
  } catch (err) {
    logger.warn({ reason: reasonOf(err) }, 'hold: release failed');
  }
}

// D-13: Redis does not know about confirmed bookings, so a winner is checked
// against PostgreSQL. Uses the partial unique index on active bookings.
async function rejectIfBooked(
  userId: string,
  eventId: string,
  seatId: string,
): Promise<void> {
  let booked: boolean;
  try {
    const rows = await query<{ id: string }>(
      `SELECT id FROM bookings
       WHERE seat_id = $1 AND status IN ('pending', 'confirmed')
       LIMIT 1`,
      [seatId],
    );
    booked = rows.length > 0;
  } catch (err) {
    // Do not leave a hold behind when PostgreSQL fails
    await releaseQuietly(userId, eventId, seatId);
    throw err;
  }

  if (booked) {
    await releaseQuietly(userId, eventId, seatId);
    throw new AppError('seat_taken', 'Seat is already held or booked');
  }
}

export async function createHold(
  userId: string,
  eventId: string,
  seatId: string,
): Promise<CreateHoldResult> {
  // 1. No PostgreSQL work once the event is in memory (D-36)
  if (!(await seatBelongsToEvent(eventId, seatId))) {
    throw new AppError('seat_not_found', 'Seat not found for this event');
  }

  // 2. Redis decides (D-5). Losers end here.
  const taken = await orUnavailable(takeHold(userId, eventId, seatId));

  // Redis lost its data (restart marker missing, D-39). Start the rebuild in
  // the background (it never rejects) and answer 503 (05 section 9).
  if (taken.result === 'not_ready') {
    void ensureBooted();
    throw new AppError(
      'service_unavailable',
      'Seat holds are starting up. Try again shortly.',
      2,
    );
  }
  if (taken.result === 'taken') {
    throw new AppError('seat_taken', 'Seat is already held or booked');
  }
  if (taken.result === 'already_has_hold') {
    throw new AppError('already_has_hold', 'You already hold another seat');
  }

  // 3. Only a NEW hold is checked in PostgreSQL (D-13). A repeat request
  // ("existing") was checked when the hold was created.
  if (taken.result === 'created') {
    await rejectIfBooked(userId, eventId, seatId);
  }

  return {
    created: taken.result === 'created',
    hold: toView(eventId, seatId, taken.expiresInSeconds),
  };
}

// GET /api/holds/me (05 section 7.3)
export async function getMyHold(userId: string): Promise<HoldView | null> {
  const current = await orUnavailable(getHold(userId));
  if (!current) return null;
  return toView(current.eventId, current.seatId, current.expiresInSeconds);
}

// DELETE /api/holds/me (05 section 7.3). Returns true if a hold was released.
export async function releaseMyHold(userId: string): Promise<boolean> {
  const current = await orUnavailable(getHold(userId));
  if (!current) return false;

  // Releasing while a payment is started would only cause a pointless refund
  // later (05 section 7.3).
  const inFlight = await query<{ id: string }>(
    `SELECT id FROM payments
     WHERE user_id = $1 AND seat_id = $2 AND status = 'started'
     LIMIT 1`,
    [userId, current.seatId],
  );
  if (inFlight.length > 0) {
    throw new AppError(
      'payment_in_progress',
      'A payment for this hold is in progress',
    );
  }

  return await orUnavailable(
    releaseHold(userId, current.eventId, current.seatId),
  );
}
