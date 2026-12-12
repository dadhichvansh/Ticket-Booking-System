import { query } from '../db.js';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';
import {
  releaseHold,
  takeHold,
  type TakeHoldResult,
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

// Any failure of the Redis call becomes 503 (05 section 9). The reason is
// logged. Failing closed is safe: no hold is granted without Redis.
async function takeHoldOr503(
  userId: string,
  eventId: string,
  seatId: string,
): Promise<TakeHoldResult> {
  try {
    return await takeHold(userId, eventId, seatId);
  } catch (err) {
    logger.warn({ reason: reasonOf(err) }, 'hold: redis call failed');
    throw new AppError(
      'service_unavailable',
      'Seat holds are temporarily unavailable. Try again shortly.',
      2,
    );
  }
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
  const taken = await takeHoldOr503(userId, eventId, seatId);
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
    hold: {
      eventId,
      seatId,
      expiresAt: new Date(
        Date.now() + taken.expiresInSeconds * 1000,
      ).toISOString(),
      expiresInSeconds: taken.expiresInSeconds,
    },
  };
}
