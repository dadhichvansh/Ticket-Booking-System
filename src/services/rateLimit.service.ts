import { redis } from '../redis.js';

// Rate-limit counters (D-38, 03 section 6.5). One key per second and per
// user or IP. This file only talks to Redis. It throws when Redis cannot be
// reached, and the caller decides (D-10: let the request through).

const COUNTER_LIFE_MS = 2000;

export const ipKey = (ip: string, second: number): string =>
  `rl:ip:${ip}:${second}`;
export const userKey = (userId: string, second: number): string =>
  `rl:user:${userId}:${second}`;

// Count one request and return the new count. The expiry is set in the same
// step as the first count, so a counter can never be left without an expiry.
//   KEYS[1] = counter key   ARGV[1] = life in ms
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return count
`;

export async function countHit(key: string): Promise<number> {
  const reply: unknown = await redis.eval(HIT_SCRIPT, {
    keys: [key],
    arguments: [String(COUNTER_LIFE_MS)],
  });
  if (typeof reply !== 'number') {
    throw new Error('unexpected reply from the rate-limit script');
  }
  return reply;
}
