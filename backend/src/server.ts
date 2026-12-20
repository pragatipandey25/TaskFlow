import http from 'http';
import { createApp } from './app.js';
import { env } from './config/env.config.js';
import { logger } from './core/logging/logger.js';
import { connectDatabase, ensureDatabaseIndexes } from './config/database.js';
import { socketServer } from './core/socket/socket.server.js';
import { createGracefulShutdown } from './core/lifecycle/shutdown.js';

async function bootstrap(): Promise<void> {
  const app = createApp();
  const server = http.createServer(app);

  // Initialize DB connections (asynchronous, non-blocking for basic liveness)
  try {
    await connectDatabase();
    await ensureDatabaseIndexes();
  } catch (err) {
    logger.warn('Continuing startup without immediate MongoDB connection (will retry)...');
  }

  // Initialize Socket.io Real-Time Telemetry Gateway
  try {
    await socketServer.init(server);
  } catch (err) {
    logger.error('Failed to initialize Socket.io server:', err);
  }

  server.listen(env.PORT, () => {
    logger.info(`🚀 TaskFlow Backend API server running on port ${env.PORT} in ${env.NODE_ENV} mode`);
    logger.info(`👉 Health Check: http://localhost:${env.PORT}/api/health`);
    logger.info(`👉 Readiness Check: http://localhost:${env.PORT}/api/health/ready`);
  });

  const shutdown = createGracefulShutdown(server);

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

bootstrap().catch((err) => {
  logger.error('Fatal bootstrap error:', err);
  process.exit(1);
});
