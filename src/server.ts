import { app } from './app.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { closePool } from './db.js';
import { closeRedis, connectRedis, redis } from './redis.js';
import { ensureBooted } from './services/bootMarker.service.js';

const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'server listening');
});

// "ready" fires on the first connect and after every reconnect. If Redis came
// back empty, the marker is missing and the rebuild runs now, without waiting
// for a hold request (D-39). ensureBooted never rejects.
redis.on('ready', () => {
  void ensureBooted();
});
connectRedis();

function shutdown(signal: string): void {
  logger.info({ signal }, 'shutting down');

  setTimeout(() => {
    logger.error('forced shutdown');
    process.exit(1);
  }, 10_000).unref();

  server.close(async () => {
    try {
      await closeRedis();
      await closePool();
      logger.info('server closed');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'error while closing pool');
      process.exit(1);
    }
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandled rejection');
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  logger.error({ err }, 'uncaught exception');
  process.exit(1);
});
