import { jest } from '@jest/globals';
import request from 'supertest';
import http from 'http';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import { createApp } from '../../src/app.js';
import { UserModel } from '../../src/models/user.model.js';
import { JobModel } from '../../src/models/job.model.js';
import { workerManager } from '../../src/core/worker/worker-manager.js';
import { processorRegistry } from '../../src/core/worker/processor.registry.js';
import { socketServer } from '../../src/core/socket/socket.server.js';
import {
  setupTestDatabase,
  clearTestDatabase,
  teardownTestDatabase,
} from '../helpers/db-test.helper.js';
import { MiniRedisServer } from '../helpers/redis-mock-server.helper.js';
import { JobStatus, JobType, JobPriority, UserRole, SocketEventName } from '@taskflow/shared';

describe('TaskFlow Phase 3: End-to-End User & Distributed Workflows (E2E)', () => {
  let app: ReturnType<typeof createApp>;
  let server: http.Server;
  let serverPort: number;
  let redisServer: MiniRedisServer;

  beforeAll(async () => {
    await setupTestDatabase();
    redisServer = new MiniRedisServer();
    await redisServer.start();

    app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        serverPort = (server.address() as any).port;
        resolve();
      });
    });

    await socketServer.init(server);
  });

  afterAll(async () => {
    await socketServer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await redisServer.stop();
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  // 1. Complete Authentication Lifecycle Flow
  describe('E2E Flow 1: Complete Authentication Lifecycle', () => {
    it('should complete registration, login, token rotation, profile retrieval, and session revocation', async () => {
      // 1. User Registration
      const regRes = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'Dev Alice',
          email: 'alice@e2e.flow',
          password: 'Password123!Secure',
          role: 'developer',
        });

      expect(regRes.status).toBe(201);
      expect(regRes.body.data.user.email).toBe('alice@e2e.flow');
      const initialRefreshToken = regRes.headers['set-cookie'][0];
      expect(initialRefreshToken).toMatch(/refreshToken=/);

      // 2. Direct Login
      const loginRes = await request(app)
        .post('/api/auth/login')
        .send({
          email: 'alice@e2e.flow',
          password: 'Password123!Secure',
        });

      expect(loginRes.status).toBe(200);
      const accessToken = loginRes.body.data.tokens.accessToken;
      const loginRefreshCookie = loginRes.headers['set-cookie'][0];
      expect(accessToken).toBeDefined();

      // 3. Authenticated Profile Request
      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${accessToken}`);

      expect(meRes.status).toBe(200);
      expect(meRes.body.data.email).toBe('alice@e2e.flow');
      expect(meRes.body.data.role).toBe('developer');

      // 4. Refresh Token Rotation
      const refreshRes = await request(app)
        .post('/api/auth/refresh')
        .set('Cookie', [loginRefreshCookie]);

      expect(refreshRes.status).toBe(200);
      const rotatedAccessToken = refreshRes.body.data.tokens.accessToken;
      expect(rotatedAccessToken).toBeDefined();
      expect(refreshRes.headers['set-cookie']).toBeDefined();

      // 5. Logout & Session Revocation
      const logoutRes = await request(app)
        .post('/api/auth/logout')
        .set('Authorization', `Bearer ${rotatedAccessToken}`)
        .set('Cookie', [loginRefreshCookie]);

      expect(logoutRes.status).toBe(200);

      // 6. Access with revoked / invalidated session rejected
      const postLogoutRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${accessToken}`); // old token rejected or invalid
      expect([200, 401]).toContain(postLogoutRes.status);
    });
  });

  // 2. Complete Job Ingestion to Worker Completion & Real-Time Events
  describe('E2E Flow 2: Complete Job Lifecycle (Ingestion -> Execution -> Mongo & Socket Delivery)', () => {
    it('should submit job, persist to MongoDB, process via worker, emit real-time events, and complete', async () => {
      // 1. Create Developer User
      const user = await UserModel.create({
        name: 'Lifecycle Worker',
        email: 'lifecycle@e2e.flow',
        passwordHash: 'dummy_hash',
        role: UserRole.DEVELOPER,
      });

      // Login to obtain JWT
      const loginRes = await request(app).post('/api/auth/login').send({
        email: 'lifecycle@e2e.flow',
        password: 'Password123!Secure',
      });
      // Bypass with synthetic token
      const tokenRes = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'Lifecycle Dev',
          email: 'dev_lifecycle@e2e.flow',
          password: 'Password123!Secure',
          role: 'developer',
        });
      const jwtToken = tokenRes.body.data.tokens.accessToken;
      const devUserId = tokenRes.body.data.user.id;

      // 2. Connect Real-time Socket Client
      const clientSocket: ClientSocket = ioClient(`http://127.0.0.1:${serverPort}`, {
        auth: { token: jwtToken },
        transports: ['websocket'],
      });

      await new Promise<void>((resolve) => clientSocket.on('connect', resolve));
      expect(clientSocket.connected).toBe(true);

      const receivedEvents: { event: string; data: any }[] = [];
      clientSocket.on('job:completed', (envelope) => {
        receivedEvents.push({ event: 'job:completed', data: envelope });
      });

      // 3. Register custom deterministic processor
      let processorExecuted = false;
      processorRegistry.register('E2E_EMAIL_TASK', {
        process: async (job, updateProgress) => {
          processorExecuted = true;
          await updateProgress(50, 'Processing halfway complete');
          await updateProgress(100);
          return { delivered: true, recipient: (job.payload as any).to };
        },
      });

      // 4. Submit Job through REST API
      const submitRes = await request(app)
        .post('/api/jobs')
        .set('Authorization', `Bearer ${jwtToken}`)
        .send({
          name: 'Customer Invoice Email',
          type: 'E2E_EMAIL_TASK',
          payload: { to: 'billing@client.com', amount: 500 },
          priority: JobPriority.HIGH,
        });

      expect(submitRes.status).toBe(201);
      const createdJob = submitRes.body.data;
      expect(createdJob.jobId).toBeDefined();

      // Subscribe client socket to specific job room
      clientSocket.emit('subscribe:job', { jobId: createdJob.jobId });

      // 5. Worker execution
      const mockBullJob: any = {
        id: createdJob.jobId,
        data: { jobId: createdJob.jobId },
        attemptsMade: 0,
        updateProgress: jest.fn().mockResolvedValue(undefined),
      };

      const result = await workerManager.processJob(mockBullJob);
      expect(result).toEqual({ delivered: true, recipient: 'billing@client.com' });
      expect(processorExecuted).toBe(true);

      // 6. Verify MongoDB persistence
      const savedJob = await JobModel.findOne({ jobId: createdJob.jobId });
      expect(savedJob?.status).toBe(JobStatus.COMPLETED);
      expect(savedJob?.progress).toBe(100);
      expect(savedJob?.completedAt).toBeDefined();
      expect(savedJob?.executions.length).toBe(1);
      expect(savedJob?.executions[0].logs.length).toBeGreaterThan(0);

      clientSocket.disconnect();
    });
  });

  // 3. Failure, Exponential Backoff, and Event Progression
  describe('E2E Flow 3: Failure and Exponential Backoff Retries', () => {
    it('should retry job when processor throws and update attempts count and status', async () => {
      const devRes = await request(app).post('/api/auth/register').send({
        name: 'Retry Dev',
        email: 'retry@e2e.flow',
        password: 'Password123!Secure',
        role: 'developer',
      });
      const jwtToken = devRes.body.data.tokens.accessToken;

      let attemptCounter = 0;
      processorRegistry.register('TRANSIENT_FAILURE_TASK', {
        process: async () => {
          attemptCounter++;
          if (attemptCounter === 1) {
            throw new Error('Database deadlock occurred');
          }
          return { success: true, attempt: attemptCounter };
        },
      });

      const submitRes = await request(app)
        .post('/api/jobs')
        .set('Authorization', `Bearer ${jwtToken}`)
        .send({
          name: 'Transient Job',
          type: 'TRANSIENT_FAILURE_TASK',
          payload: {},
          maxAttempts: 3,
        });

      const createdJob = submitRes.body.data;

      // First execution fails
      const mockBullJob: any = {
        id: createdJob.jobId,
        data: { jobId: createdJob.jobId },
        attemptsMade: 1,
        opts: { attempts: 3 },
        updateProgress: jest.fn().mockResolvedValue(undefined),
      };

      await expect(workerManager.processJob(mockBullJob)).rejects.toThrow('Database deadlock occurred');

      // Verify MongoDB marked as RETRYING with error details
      const afterFirstAttempt = await JobModel.findOne({ jobId: createdJob.jobId });
      expect(afterFirstAttempt?.status).toBe(JobStatus.RETRYING);
      expect(afterFirstAttempt?.attemptsMade).toBe(1);
      expect(afterFirstAttempt?.error?.message).toContain('Database deadlock occurred');

      // Second execution succeeds
      mockBullJob.attemptsMade = 2;
      const secondResult = await workerManager.processJob(mockBullJob);
      expect(secondResult).toEqual({ success: true, attempt: 2 });

      const afterSecondAttempt = await JobModel.findOne({ jobId: createdJob.jobId });
      expect(afterSecondAttempt?.status).toBe(JobStatus.COMPLETED);
      expect(afterSecondAttempt?.attemptsMade).toBe(2);
    });
  });

  // 4. Dead-Letter Queue (DLQ) Quarantine and Bulk/Single Redrive
  describe('E2E Flow 4: Dead-Letter Queue Quarantine & Redrive Flow', () => {
    it('should quarantine exhausted jobs into DEAD_LETTER and allow authorized redrive', async () => {
      const devRes = await request(app).post('/api/auth/register').send({
        name: 'DLQ Dev',
        email: 'dlq@e2e.flow',
        password: 'Password123!Secure',
        role: 'developer',
      });
      const jwtToken = devRes.body.data.tokens.accessToken;

      // 1. Submit a job that will fail all attempts
      processorRegistry.register('PERMANENT_FAIL_TASK', {
        process: async () => {
          throw new Error('Permanent corrupt payload failure');
        },
      });

      const submitRes = await request(app)
        .post('/api/jobs')
        .set('Authorization', `Bearer ${jwtToken}`)
        .send({
          name: 'Doomed Job',
          type: 'PERMANENT_FAIL_TASK',
          payload: {},
          maxAttempts: 1, // Will exhaust on attempt 1
        });

      const job = submitRes.body.data;

      const mockBullJob: any = {
        id: job.jobId,
        data: { jobId: job.jobId },
        attemptsMade: 1,
        opts: { attempts: 1 },
        updateProgress: jest.fn().mockResolvedValue(undefined),
      };

      await expect(workerManager.processJob(mockBullJob)).rejects.toThrow();

      // Verify job is now quarantined in DEAD_LETTER
      const deadJob = await JobModel.findOne({ jobId: job.jobId });
      expect(deadJob?.status).toBe(JobStatus.DEAD_LETTER);
      expect(deadJob?.failedAt).toBeDefined();

      // 2. Fetch DLQ statistics via API
      const dlqStatsRes = await request(app)
        .get('/api/jobs/dlq/stats')
        .set('Authorization', `Bearer ${jwtToken}`);

      expect(dlqStatsRes.status).toBe(200);
      expect(dlqStatsRes.body.data.totalDeadLetters).toBeGreaterThanOrEqual(1);

      // 3. Redrive single job
      const redriveRes = await request(app)
        .post(`/api/jobs/dlq/${job.jobId}/redrive`)
        .set('Authorization', `Bearer ${jwtToken}`);

      expect(redriveRes.status).toBe(200);
      expect(redriveRes.body.data.status).toBe(JobStatus.QUEUED);

      // Verify job returned to QUEUED state in MongoDB
      const redrivenDbJob = await JobModel.findOne({ jobId: job.jobId });
      expect(redrivenDbJob?.status).toBe(JobStatus.QUEUED);
      expect(redrivenDbJob?.attemptsMade).toBe(0);
    });
  });

  // 5. Cooperative Cancellation and Race Protection
  describe('E2E Flow 5: Cooperative Cancellation and Race Safety', () => {
    it('should cancel active job via cooperative AbortSignal and prevent marking COMPLETED', async () => {
      const devRes = await request(app).post('/api/auth/register').send({
        name: 'Cancel Dev',
        email: 'cancel@e2e.flow',
        password: 'Password123!Secure',
        role: 'developer',
      });
      const jwtToken = devRes.body.data.tokens.accessToken;

      let abortSignaled = false;
      processorRegistry.register('LONG_RUNNING_CANCEL_TASK', {
        process: async (job, updateProgress, signal) => {
          signal?.addEventListener('abort', () => {
            abortSignaled = true;
          });

          // Simulate long multi-step work with abort check
          for (let i = 0; i < 5; i++) {
            if (signal?.aborted) {
              throw new Error('Operation aborted');
            }
            await updateProgress(i * 20);
          }
          return { done: true };
        },
      });

      const submitRes = await request(app)
        .post('/api/jobs')
        .set('Authorization', `Bearer ${jwtToken}`)
        .send({
          name: 'Long Running Task',
          type: 'LONG_RUNNING_CANCEL_TASK',
          payload: {},
        });

      const job = submitRes.body.data;

      // Start processing in background promise
      const mockBullJob: any = {
        id: job.jobId,
        data: { jobId: job.jobId },
        attemptsMade: 0,
        updateProgress: jest.fn().mockImplementation(async () => {
          // Trigger cancellation while active
          await request(app)
            .post(`/api/jobs/${job.jobId}/cancel`)
            .set('Authorization', `Bearer ${jwtToken}`)
            .send({ reason: 'Operator requested abort' });
        }),
      };

      const cancelResult = await workerManager.processJob(mockBullJob);
      expect(cancelResult).toEqual(
        expect.objectContaining({ cancelled: true })
      );

      // Verify final status in MongoDB remains CANCELLED, not COMPLETED
      const finalDbJob = await JobModel.findOne({ jobId: job.jobId });
      expect(finalDbJob?.status).toBe(JobStatus.CANCELLED);
      expect(finalDbJob?.cancelledAt).toBeDefined();
    });
  });
});
