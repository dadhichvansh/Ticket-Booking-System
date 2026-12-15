import { randomUUID } from 'node:crypto';
import { redis } from '../redis.js';

// Seat-map cache (D-4, D-37, 03 section 6.4). This file only talks to Redis.
// Every function throws when Redis cannot be reached. The caller decides.

export const FRESH_MS = 2000; // normal life of a cached map
export const STALE_MS = 10_000; // life of the stale copy
const LOCK_MS = 5000; // a rebuild never takes this long

const freshKey = (eventId: string): string => `seatmap:${eventId}`;
const staleKey = (eventId: string): string => `seatmap:stale:${eventId}`;
const lockKey = (eventId: string): string => `seatmap:lock:${eventId}`;

// Both copies are written in one step.
//   KEYS[1] = fresh key  KEYS[2] = stale key
//   ARGV[1] = map as JSON  ARGV[2] = fresh life ms  ARGV[3] = stale life ms
const STORE_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[3])
return 1
`;

// Take the rebuild lock only if nobody has it (SET NX).
//   KEYS[1] = lock key  ARGV[1] = owner token  ARGV[2] = life ms
// Reply: 1 got the lock, 0 someone else has it
const LOCK_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
end
return 0
`;

// Remove the lock only if it is still ours.
//   KEYS[1] = lock key  ARGV[1] = owner token
const UNLOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

async function readKey(key: string): Promise<string | null> {
  const value: unknown = await redis.get(key);
  return typeof value === 'string' ? value : null;
}

export function readFresh(eventId: string): Promise<string | null> {
  return readKey(freshKey(eventId));
}

export function readStale(eventId: string): Promise<string | null> {
  return readKey(staleKey(eventId));
}

export async function storeMap(eventId: string, json: string): Promise<void> {
  await redis.eval(STORE_SCRIPT, {
    keys: [freshKey(eventId), staleKey(eventId)],
    arguments: [json, String(FRESH_MS), String(STALE_MS)],
  });
}

// Returns an owner token if we got the lock, or null if someone else has it.
export async function tryLock(eventId: string): Promise<string | null> {
  const token = randomUUID();
  const reply: unknown = await redis.eval(LOCK_SCRIPT, {
    keys: [lockKey(eventId)],
    arguments: [token, String(LOCK_MS)],
  });
  return reply === 1 ? token : null;
}

export async function unlock(eventId: string, token: string): Promise<void> {
  await redis.eval(UNLOCK_SCRIPT, {
    keys: [lockKey(eventId)],
    arguments: [token],
  });
}
