import { config } from '../config.js';
import { redis } from '../redis.js';

// Key names from 03 section 6.1
export const holdKey = (eventId: string, seatId: string): string =>
  `hold:${eventId}:${seatId}`;
export const userHoldKey = (userId: string): string => `userhold:${userId}`;
// Restart marker (03 section 6.6, D-39). No expiry. A Redis restart removes it.
export const bootKey = 'redis:boot';

// Take a hold (03 section 6.2, D-5). Redis runs the whole script as one step,
// so two users can never both win the same seat.
//   KEYS[1] = userhold:{userId}      ARGV[1] = userId
//   KEYS[2] = hold:{eventId}:{seatId} ARGV[2] = "eventId:seatId"
//   KEYS[3] = redis:boot              ARGV[3] = life in seconds
//                                     ARGV[4] = "1" check the marker, "0" do not
// Reply: {code, seconds}
//   0 taken, 1 created, 2 existing, 3 already_has_hold, 4 not_ready
// The 'hold:' prefix below must match holdKey() above.
const TAKE_HOLD_SCRIPT = `
local userHold = KEYS[1]
local seatHold = KEYS[2]
local bootKey = KEYS[3]
local userId = ARGV[1]
local seatRef = ARGV[2]
local ttl = tonumber(ARGV[3])
local checkBoot = ARGV[4]

if checkBoot == '1' and redis.call('EXISTS', bootKey) == 0 then
  return {4, 0}
end

local current = redis.call('GET', userHold)
if current then
  if redis.call('GET', 'hold:' .. current) == userId then
    if current == seatRef then
      return {2, redis.call('TTL', seatHold)}
    end
    return {3, 0}
  end
  redis.call('DEL', userHold)
end

if redis.call('EXISTS', seatHold) == 1 then
  return {0, 0}
end

redis.call('SET', seatHold, userId, 'EX', ttl)
redis.call('SET', userHold, seatRef, 'EX', ttl)
return {1, ttl}
`;

// Release a hold only if the caller owns it (03 section 6.2).
//   KEYS[1] = hold:{eventId}:{seatId}   ARGV[1] = userId
//   KEYS[2] = userhold:{userId}         ARGV[2] = "eventId:seatId"
// Reply: 1 released, 0 nothing released
const RELEASE_HOLD_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[1])
if redis.call('GET', KEYS[2]) == ARGV[2] then
  redis.call('DEL', KEYS[2])
end
return 1
`;

// Read the caller's current hold (05 section 7.3). One script, so the pointer,
// the owner check and the remaining life are read in one step.
//   KEYS[1] = userhold:{userId}   ARGV[1] = userId
// Reply: {1, "eventId:seatId", secondsLeft}, or {0, "", 0} when there is no
// live hold (no pointer, or the pointer is stale).
// The 'hold:' prefix below must match holdKey() above.
const GET_HOLD_SCRIPT = `
local ref = redis.call('GET', KEYS[1])
if not ref then
  return {0, '', 0}
end
local seatKey = 'hold:' .. ref
if redis.call('GET', seatKey) ~= ARGV[1] then
  return {0, '', 0}
end
return {1, ref, redis.call('TTL', seatKey)}
`;

export type TakeHoldResult =
  | { result: 'created'; expiresInSeconds: number }
  | { result: 'existing'; expiresInSeconds: number }
  | { result: 'taken' }
  | { result: 'already_has_hold' }
  | { result: 'not_ready' };

export type CurrentHold = {
  eventId: string;
  seatId: string;
  expiresInSeconds: number;
};

// checkBoot is true for every normal hold request. Only the rebuild after a
// Redis restart passes false (D-39).
export async function takeHold(
  userId: string,
  eventId: string,
  seatId: string,
  ttlSeconds: number = config.HOLD_SECONDS,
  checkBoot: boolean = true,
): Promise<TakeHoldResult> {
  const reply: unknown = await redis.eval(TAKE_HOLD_SCRIPT, {
    keys: [userHoldKey(userId), holdKey(eventId, seatId), bootKey],
    arguments: [
      userId,
      `${eventId}:${seatId}`,
      String(ttlSeconds),
      checkBoot ? '1' : '0',
    ],
  });

  if (
    !Array.isArray(reply) ||
    typeof reply[0] !== 'number' ||
    typeof reply[1] !== 'number'
  ) {
    throw new Error('unexpected reply from the hold script');
  }
  const [code, seconds] = reply as [number, number];

  switch (code) {
    case 0:
      return { result: 'taken' };
    case 1:
      return { result: 'created', expiresInSeconds: seconds };
    case 2:
      return { result: 'existing', expiresInSeconds: seconds };
    case 3:
      return { result: 'already_has_hold' };
    case 4:
      return { result: 'not_ready' };
    default:
      throw new Error(`unknown code from the hold script: ${code}`);
  }
}

// Returns true if this user's hold was released, false if there was nothing
// to release (or the hold belongs to someone else).
export async function releaseHold(
  userId: string,
  eventId: string,
  seatId: string,
): Promise<boolean> {
  const reply: unknown = await redis.eval(RELEASE_HOLD_SCRIPT, {
    keys: [holdKey(eventId, seatId), userHoldKey(userId)],
    arguments: [userId, `${eventId}:${seatId}`],
  });
  return reply === 1;
}

// Returns the user's live hold, or null if there is none.
export async function getHold(userId: string): Promise<CurrentHold | null> {
  const reply: unknown = await redis.eval(GET_HOLD_SCRIPT, {
    keys: [userHoldKey(userId)],
    arguments: [userId],
  });

  if (!Array.isArray(reply) || typeof reply[0] !== 'number') {
    throw new Error('unexpected reply from the get-hold script');
  }
  if (reply[0] === 0) return null;

  const ref: unknown = reply[1];
  const seconds: unknown = reply[2];
  if (typeof ref !== 'string' || typeof seconds !== 'number') {
    throw new Error('unexpected reply from the get-hold script');
  }
  const [eventId, seatId] = ref.split(':');
  if (!eventId || !seatId) {
    throw new Error(`bad hold reference from the get-hold script: ${ref}`);
  }
  return { eventId, seatId, expiresInSeconds: seconds };
}

// Which of these seats have a live hold key? (seat map, 05 section 3.5)
// One MGET for all seats of the event. Only seat ids come back, never the
// user id stored in the key. Throws when Redis is not reachable, and the
// caller decides what to do (the seat map answers "holdsKnown": false).
export async function getHeldSeatIds(
  eventId: string,
  seatIds: string[],
): Promise<Set<string>> {
  const held = new Set<string>();
  if (seatIds.length === 0) return held;

  const values = await redis.mGet(seatIds.map((id) => holdKey(eventId, id)));
  values.forEach((value, i) => {
    const seatId = seatIds[i];
    if (value !== null && seatId !== undefined) held.add(seatId);
  });
  return held;
}
