import { createClient } from 'redis';
import { config } from './config.js';
import { logger } from './logger.js';

// One shared client for the whole app copy (D-33).
// disableOfflineQueue: while Redis is down, a command fails at once
// instead of waiting. Callers turn that into a 503 (05 section 9).
export const redis = createClient({
  url: config.REDIS_URL,
  disableOfflineQueue: true,
  socket: {
    connectTimeout: 2000,
    // wait 200 ms, 400 ms, ... up to 2 s between tries, and never give up
    reconnectStrategy: (retries) => Math.min((retries + 1) * 200, 2000),
  },
});

// Without an 'error' listener, a connection error would crash the process
redis.on('error', (err: unknown) => {
  logger.warn(
    { reason: err instanceof Error ? err.message : String(err) },
    'redis error',
  );
});
redis.on('ready', () => logger.info('redis ready'));
redis.on('end', () => logger.warn('redis connection closed'));

// Starts connecting in the background. The app does not wait for it,
// so it also starts when Redis is down (D-33).
export function connectRedis(): void {
  redis.connect().catch((err: unknown) => {
    logger.warn(
      { reason: err instanceof Error ? err.message : String(err) },
      'redis first connect failed',
    );
  });
}

export async function closeRedis(): Promise<void> {
  try {
    if (redis.isOpen) await redis.quit();
  } catch {
    // Redis is down or already closed. The process exits right after.
  }
}
