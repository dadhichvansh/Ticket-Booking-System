import { setTimeout as sleep } from 'node:timers/promises';
import { query } from '../db.js';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';
import { getHeldSeatIds } from './holdStore.service.js';
import {
  readFresh,
  readStale,
  storeMap,
  tryLock,
  unlock,
} from './seatMapCache.service.js';

type EventRow = {
  id: string; // BIGINT comes back from pg as a string
  name: string;
  starts_at: Date; // TIMESTAMPTZ comes back as a JS Date
  price_rupees: number; // INTEGER comes back as a number
  total_seats: number; // count() is BIGINT, so we cast it to int in SQL
};

type SeatRow = {
  id: string; // BIGINT comes back as a string
  row_label: string;
  seat_number: number; // INTEGER comes back as a number
};

type BookedSeatRow = {
  seat_id: string;
};

export type SeatMap = {
  eventId: string;
  generatedAt: string;
  holdsKnown: boolean;
  seats: {
    id: string;
    row: string;
    number: number;
    status: 'available' | 'held' | 'booked';
  }[];
};

// totalSeats is counted from the seats table (05 section 3.3).
// LEFT JOIN so an event with no seats still appears, with 0.
const SELECT_EVENT = `
  SELECT e.id, e.name, e.starts_at, e.price_rupees,
         count(s.id)::int AS total_seats
  FROM events e
  LEFT JOIN seats s ON s.event_id = e.id
`;

function toEvent(row: EventRow) {
  return {
    id: row.id,
    name: row.name,
    startsAt: row.starts_at.toISOString(),
    priceRupees: row.price_rupees,
    totalSeats: row.total_seats,
  };
}

export async function listEvents() {
  const rows = await query<EventRow>(
    `${SELECT_EVENT} GROUP BY e.id ORDER BY e.starts_at, e.id`,
  );
  return rows.map(toEvent);
}

export async function getEvent(eventId: string) {
  const rows = await query<EventRow>(
    `${SELECT_EVENT} WHERE e.id = $1 GROUP BY e.id`,
    [eventId],
  );
  const row = rows[0];
  if (!row) throw new AppError('event_not_found', 'Event not found');
  return toEvent(row);
}

// Builds the map from PostgreSQL (booked seats) and Redis (held seats).
// If Redis cannot be reached, the map is built from PostgreSQL only and says
// "holdsKnown": false (05 section 9, D-15). eventId must be canonical.
async function buildSeatMap(eventId: string): Promise<SeatMap> {
  const eventRows = await query<{ id: string }>(
    'SELECT id FROM events WHERE id = $1',
    [eventId],
  );
  if (!eventRows[0]) throw new AppError('event_not_found', 'Event not found');

  // Row labels may grow past one letter (A..Z, AA, AB...). Shorter labels first,
  // then alphabetical, so B comes before AA.
  const seatsQuery = query<SeatRow>(
    `SELECT id, row_label, seat_number
     FROM seats
     WHERE event_id = $1
     ORDER BY length(row_label), row_label, seat_number`,
    [eventId],
  );

  // Uses idx_bookings_event_active (04). Only active bookings block a seat,
  // so cancelled, refund_failed and refunded rows are not listed (FR-20).
  const bookedQuery = query<BookedSeatRow>(
    `SELECT seat_id
     FROM bookings
     WHERE event_id = $1 AND status IN ('pending', 'confirmed')`,
    [eventId],
  );

  const [seats, booked] = await Promise.all([seatsQuery, bookedQuery]);
  const bookedIds = new Set(booked.map((b) => b.seat_id));

  let heldIds = new Set<string>();
  let holdsKnown = true;
  try {
    heldIds = await getHeldSeatIds(
      eventId,
      seats.map((s) => s.id),
    );
  } catch (err) {
    holdsKnown = false;
    logger.warn(
      { reason: err instanceof Error ? err.message : String(err) },
      'seat map: redis unavailable, holds not shown',
    );
  }

  return {
    eventId,
    generatedAt: new Date().toISOString(),
    holdsKnown,
    seats: seats.map((s) => ({
      id: s.id,
      row: s.row_label,
      number: s.seat_number,
      // booked wins over held: a confirmed booking may still have a hold key
      status: bookedIds.has(s.id)
        ? ('booked' as const)
        : heldIds.has(s.id)
          ? ('held' as const)
          : ('available' as const),
    })),
  };
}

// A cache problem must never break the seat map. undefined = Redis failed.
async function safely<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (err) {
    logger.debug(
      { reason: err instanceof Error ? err.message : String(err) },
      'seat map cache: redis call failed',
    );
    return undefined;
  }
}

function parseMap(json: string): SeatMap {
  // We wrote this JSON ourselves in storeMap
  return JSON.parse(json) as SeatMap;
}

// How long a request that lost the lock waits when there is no stale copy
const WAIT_TRIES = 5;
const WAIT_STEP_MS = 40;

// Seat map with the cache (D-4, D-37). The caller's eventId is validated as
// digits only (up to 18), but "01" and "1" are the same event in PostgreSQL
// and different keys in Redis, so the plain form is used from here on.
export async function getSeatMap(eventId: string): Promise<SeatMap> {
  const id = String(BigInt(eventId));

  // 1. Fresh copy: no PostgreSQL work
  const fresh = await safely(() => readFresh(id));
  if (fresh === undefined) return buildSeatMap(id); // Redis down, no cache
  if (fresh !== null) return parseMap(fresh);

  // 2. Miss: one request rebuilds, under the lock
  const token = await safely(() => tryLock(id));
  if (token === undefined) return buildSeatMap(id);
  if (token !== null) {
    try {
      const map = await buildSeatMap(id);
      // Never store a map that was built without the holds
      if (map.holdsKnown) await safely(() => storeMap(id, JSON.stringify(map)));
      return map;
    } finally {
      await safely(() => unlock(id, token));
    }
  }

  // 3. Someone else is rebuilding: return the stale copy
  const stale = await safely(() => readStale(id));
  if (stale) return parseMap(stale);

  // 4. No stale copy yet (first request): wait a little for the rebuild
  for (let i = 0; i < WAIT_TRIES; i++) {
    await sleep(WAIT_STEP_MS);
    const again = await safely(() => readFresh(id));
    if (again) return parseMap(again);
  }

  // 5. Still nothing: build it without storing it
  return buildSeatMap(id);
}
