import { query } from '../db.js';

// Seat ids of each event, kept in memory (D-36). Seeded seats never change.
// Only seat ids are kept here. Nothing about who holds or owns a seat.
const seatsByEvent = new Map<string, Set<string>>();

// One load per event at a time: 500 first requests share one query
const loading = new Map<string, Promise<Set<string>>>();

async function loadEvent(eventId: string): Promise<Set<string>> {
  const rows = await query<{ id: string }>(
    'SELECT id FROM seats WHERE event_id = $1',
    [eventId],
  );
  const seats = new Set(rows.map((r) => r.id));
  // An empty result is not stored, so random event ids cannot grow memory
  if (seats.size > 0) seatsByEvent.set(eventId, seats);
  return seats;
}

export async function seatBelongsToEvent(
  eventId: string,
  seatId: string,
): Promise<boolean> {
  // "01" would reach PostgreSQL as 1 but make a different Redis key. Only the
  // plain form of a number is accepted. The seat ids in the set are plain too.
  if (String(BigInt(eventId)) !== eventId) return false;

  let seats = seatsByEvent.get(eventId);
  if (!seats) {
    let pending = loading.get(eventId);
    if (!pending) {
      pending = loadEvent(eventId).finally(() => loading.delete(eventId));
      loading.set(eventId, pending);
    }
    seats = await pending;
  }
  return seats.has(seatId);
}
