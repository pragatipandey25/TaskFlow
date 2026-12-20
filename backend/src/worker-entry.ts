import { env } from './config/env.config.js';
import { logger } from './core/logging/logger.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { disconnectRedis, getRedisClient } from './config/redis.js';
import { registerDefaultProcessors } from './core/worker/register-processors.js';
import { workerManager } from './core/worker/worker-manager.js';
import { jobReconciliationService } from './core/queue/reconciliation.service.js';
import { workerHeartbeatService } from './core/worker/worker-heartbeat.service.js';

/**
 * TaskFlow Background Worker Process Entrypoint
 * This process executes independently of the Express HTTP server,
 * consuming jobs from BullMQ Redis queues with concurrent processing.
 */
async function startWorker(): Promise<void> {
  logger.info(`Starting TaskFlow Worker Process [PID: ${process.pid}] in ${env.NODE_ENV} mode...`);

  try {
    await connectDatabase();
    logger.info('Worker process connected to MongoDB');
  } catch (err) {
    logger.error('Worker failed to connect to MongoDB:', err);
    process.exit(1);
  }

  // Establish lazy Redis client connection for heartbeats and cross-process Socket.io events
  try {
    const redis = getRedisClient();
    if (redis.status === 'wait') {
      await Promise.race([
        redis.connect(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Redis connect timeout')), 3000)),
      ]);
    }
  } catch (err) {
    logger.warn('Worker initial Redis publisher/heartbeat connect deferred (will retry):', err);
  }

  // Register built-in demonstration job handlers
  registerDefaultProcessors();

  // Initialize and start the BullMQ worker instance
  workerManager.startWorker(env.DEFAULT_QUEUE_NAME);
  logger.info(
    `Worker runtime initialized [WorkerID: ${workerManager.getWorkerId()}]. Listening on queue '${env.DEFAULT_QUEUE_NAME}' with concurrency ${env.WORKER_CONCURRENCY}.`
  );

  // Initialize Worker Heartbeat & Telemetry
  await workerHeartbeatService.startHeartbeat(
    workerManager.getWorkerId(),
    workerManager.getQueuesSubscribed(),
    env.WORKER_CONCURRENCY,
    () => workerManager.getActiveJobCount(),
    15000
  );

  // Start periodic fleet watchdog to identify stalled/degraded workers
  workerHeartbeatService.startWatchdog(30000);

  // Start periodic dual-write reconciliation sweeper
  jobReconciliationService.startPeriodicReconciliation(30000);

  const shutdown = async (signal: string) => {
    logger.info(`Worker received ${signal}. Initiating graceful worker shutdown sequence...`);
    try {
      workerHeartbeatService.stopWatchdog();
      jobReconciliationService.stopPeriodicReconciliation();
      await workerHeartbeatService.stopHeartbeat(workerManager.getWorkerId());
      await workerManager.shutdown();
      await disconnectDatabase();
      await disconnectRedis();
      logger.info('Worker graceful shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error('Error during worker shutdown:', err);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startWorker().catch((err) => {
  logger.error('Fatal error in worker process:', err);
  process.exit(1);
});
