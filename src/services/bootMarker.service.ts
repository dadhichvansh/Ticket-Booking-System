import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { query } from '../db.js';
import { logger } from '../logger.js';
import { redis } from '../redis.js';
import { bootKey, takeHold } from './holdStore.service.js';

// Redis restart marker and rebuild (D-39, 03 sections 5.2 and 6.6).
// Redis has no persistence (D-32), so after a restart the marker is gone.
// Until it is set again, the hold script answers "not ready" and the app
// answers 503. One app copy rebuilds, under a lock.

const LOCK_KEY = 'redis:boot:lock';
const LOCK_MS = 60_000; // a rebuild never takes this long

// Take the lock only if nobody has it.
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

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Re-hold every seat that has a started payment, for that payment's user.
// The recovery of such a payment does not need the hold (03 section 5.1), but
// without it another user could take the seat and cause a refund later.
async function rebuild(): Promise<number> {
  const rows = await query<{
    user_id: string;
    event_id: string;
    seat_id: string;
  }>(`SELECT user_id, event_id, seat_id FROM payments WHERE status = 'started'`);

  // Same life as the extension in 05 section 7.4: payment timeout + 30 s
  const ttlSeconds = Math.ceil(config.PAYMENT_TIMEOUT_MS / 1000) + 30;

  let reheld = 0;
  for (const row of rows) {
    // checkBoot is false: the marker is not set yet, that is the point
    const result = await takeHold(
      row.user_id,
      row.event_id,
      row.seat_id,
      ttlSeconds,
      false,
    );
    if (result.result === 'created' || result.result === 'existing') {
      reheld++;
    } else {
      logger.warn(
        { userId: row.user_id, seatId: row.seat_id, result: result.result },
        'rebuild: seat not re-held',
      );
    }
  }
  return reheld;
}

async function run(): Promise<void> {
  let token: string | null = null;
  try {
    if ((await redis.exists(bootKey)) === 1) return;

    const mine = randomUUID();
    const reply: unknown = await redis.eval(LOCK_SCRIPT, {
      keys: [LOCK_KEY],
      arguments: [mine, String(LOCK_MS)],
    });
    if (reply !== 1) return; // another copy is rebuilding
    token = mine;

    const reheld = await rebuild();
    await redis.set(bootKey, String(Date.now()));
    logger.info({ reheldSeats: reheld }, 'redis rebuild done, boot marker set');
  } catch (err) {
    // Marker stays missing, so the next hold request or reconnect tries again
    logger.warn({ reason: reasonOf(err) }, 'redis rebuild failed');
  } finally {
    if (token) {
      try {
        await redis.eval(UNLOCK_SCRIPT, {
          keys: [LOCK_KEY],
          arguments: [token],
        });
      } catch {
        // Redis went away again. The lock expires by itself.
      }
    }
  }
}

// Callers in this process share one running rebuild. This function never
// rejects, so it is safe to call without await (an unhandled rejection would
// stop the process, see server.ts).
let running: Promise<void> | null = null;

export function ensureBooted(): Promise<void> {
  if (!running) {
    running = run().finally(() => {
      running = null;
    });
  }
  return running;
}
