import http from 'http';
import { logger } from '../logging/logger.js';
import { connectDatabase, disconnectDatabase } from '../../config/database.js';
import { disconnectRedis } from '../../config/redis.js';
import { queueService } from '../queue/queue.service.js';
import { socketServer } from '../socket/socket.server.js';

export interface ShutdownDependencies {
  closeSocketServer?: () => Promise<void>;
  closeQueues?: () => Promise<void>;
  disconnectDatabase?: () => Promise<void>;
  disconnectRedis?: () => Promise<void>;
  onExit?: (code: number) => void;
  timeoutMs?: number;
}

/**
 * Creates an idempotent graceful shutdown handler that closes Socket.io and idle
 * HTTP keep-alive connections before draining data stores, preventing persistent
 * WebSocket clients from blocking http.Server.close() until timeout.
 */
export function createGracefulShutdown(
  server: http.Server,
  deps: ShutdownDependencies = {}
): (signal: string) => Promise<void> {
  const {
    closeSocketServer = () => socketServer.close(),
    closeQueues = () => queueService.closeAll(),
    disconnectDatabase: closeDb = disconnectDatabase,
    disconnectRedis: closeRedis = disconnectRedis,
    onExit = (code: number) => process.exit(code),
    timeoutMs = 10000,
  } = deps;

  let shutdownPromise: Promise<void> | null = null;

  return (signal: string): Promise<void> => {
    if (shutdownPromise) {
      logger.info(`Received duplicate ${signal}; graceful shutdown already in progress.`);
      return shutdownPromise;
    }

    logger.info(`Received ${signal}. Initiating graceful shutdown...`);

    shutdownPromise = (async () => {
      const forceTimer = setTimeout(() => {
        logger.error(`Forced shutdown due to timeout (${timeoutMs}ms)`);
        onExit(1);
      }, timeoutMs);
      forceTimer.unref();

      try {
        // Close idle HTTP keep-alive sockets immediately while preserving active requests
        server.closeIdleConnections?.();

        // Close Socket.io first so connected WebSocket clients detach cleanly and adapters unhook
        await closeSocketServer();

        // Ensure HTTP server finishes closing if still listening (e.g. Socket.io was not initialized)
        if (server.listening) {
          server.closeIdleConnections?.();
          await new Promise<void>((resolve, reject) => {
            server.close((err) => {
              const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
              if (err && errCode !== 'ERR_SERVER_NOT_RUNNING') {
                reject(err);
                return;
              }
              resolve();
            });
          });
        }
        logger.info('HTTP server closed');

        await closeQueues();
        await closeDb();
        await closeRedis();
        clearTimeout(forceTimer);
        logger.info('Graceful shutdown completed successfully');
        onExit(0);
      } catch (err) {
        clearTimeout(forceTimer);
        logger.error('Error during shutdown cleanup:', err);
        onExit(1);
      }
    })();

    return shutdownPromise;
  };
}

export { connectDatabase };
