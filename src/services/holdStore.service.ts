import { config } from '../config.js';
import { redis } from '../redis.js';

// Key names from 03 section 6.1
export const holdKey = (eventId: string, seatId: string): string =>
  `hold:${eventId}:${seatId}`;
export const userHoldKey = (userId: string): string => `userhold:${userId}`;

// Take a hold (03 section 6.2, D-5). Redis runs the whole script as one step,
// so two users can never both win the same seat.
//   KEYS[1] = userhold:{userId}      ARGV[1] = userId
//   KEYS[2] = hold:{eventId}:{seatId} ARGV[2] = "eventId:seatId"
//                                     ARGV[3] = life in seconds
// Reply: {code, seconds}  code 0 taken, 1 created, 2 existing, 3 already_has_hold
// The 'hold:' prefix below must match holdKey() above.
const TAKE_HOLD_SCRIPT = `
local userHold = KEYS[1]
local seatHold = KEYS[2]
local userId = ARGV[1]
local seatRef = ARGV[2]
local ttl = tonumber(ARGV[3])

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

export type TakeHoldResult =
  | { result: 'created'; expiresInSeconds: number }
  | { result: 'existing'; expiresInSeconds: number }
  | { result: 'taken' }
  | { result: 'already_has_hold' };

export async function takeHold(
  userId: string,
  eventId: string,
  seatId: string,
  ttlSeconds: number = config.HOLD_SECONDS,
): Promise<TakeHoldResult> {
  const reply: unknown = await redis.eval(TAKE_HOLD_SCRIPT, {
    keys: [userHoldKey(userId), holdKey(eventId, seatId)],
    arguments: [userId, `${eventId}:${seatId}`, String(ttlSeconds)],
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
