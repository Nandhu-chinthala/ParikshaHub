import type { Express } from 'express';
import type { Logger } from 'pino';

export interface StartServiceOptions {
  app: Express;
  port: number;
  logger: Logger;
  /** Cleanup hooks (close DB pool, AMQP channel, ...) run after the HTTP server stops accepting requests. */
  onShutdown?: Array<() => Promise<void>>;
  shutdownTimeoutMs?: number;
}

/**
 * Starts listening and installs graceful shutdown: on SIGTERM/SIGINT stop accepting
 * connections, let in-flight requests finish, run cleanup hooks, then exit. A timeout
 * forces exit so a stuck connection cannot block a deploy forever.
 */
export function startService({ app, port, logger, onShutdown = [], shutdownTimeoutMs = 10_000 }: StartServiceOptions) {
  const server = app.listen(port, () => logger.info({ port }, 'service listening'));
  let shuttingDown = false;

  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutdown started');
    const force = setTimeout(() => {
      logger.error('shutdown timed out, forcing exit');
      process.exit(1);
    }, shutdownTimeoutMs);
    force.unref();

    server.close(async (closeErr) => {
      let failed = Boolean(closeErr);
      for (const hook of onShutdown) {
        try {
          await hook();
        } catch (err) {
          failed = true;
          logger.error({ err }, 'shutdown hook failed');
        }
      }
      logger.info('shutdown complete');
      process.exit(failed ? 1 : 0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled rejection'));
  return server;
}
