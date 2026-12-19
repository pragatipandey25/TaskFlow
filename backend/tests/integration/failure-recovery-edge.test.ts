import { jest } from '@jest/globals';
import http from 'http';
import { AddressInfo } from 'net';
import mongoose from 'mongoose';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient } from 'socket.io-client';
import {
  setupTestDatabase,
  teardownTestDatabase,
  clearTestDatabase,
} from '../helpers/db-test.helper.js';
import { disconnectRedis } from '../../src/config/redis.js';
import { JobModel } from '../../src/models/job.model.js';
import { WorkerModel } from '../../src/models/worker.model.js';
import { dlqService } from '../../src/core/queue/dlq.service.js';
import { queueService } from '../../src/core/queue/queue.service.js';
import { createGracefulShutdown } from '../../src/core/lifecycle/shutdown.js';
import { workerManager } from '../../src/core/worker/worker-manager.js';
import { registerDefaultProcessors } from '../../src/core/worker/register-processors.js';
import { JobPriority, JobStatus, JobType, UserRole, WorkerStatus } from '@taskflow/shared';

describe('M10.3 Failure Recovery Edge Cases (Integration)', () => {
  const userId = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    await setupTestDatabase();
    registerDefaultProcessors();
  });

  afterAll(async () => {
    await teardownTestDatabase();
    await disconnectRedis();
  });

  beforeEach(async () => {
    await clearTestDatabase();
    jest.restoreAllMocks();
  });

  it('closes prior orphaned PROCESSING execution records when a stalled job is reclaimed', async () => {
    const crashedStartedAt = new Date(Date.now() - 15000);
    const job = await JobModel.create({
      jobId: 'job_orphan_exec_cleanup_01',
      userId,
      name: 'Stalled Orphan Cleanup Job',
      type: JobType.EMAIL_SIMULATION,
      payload: { to: 'recover@taskflow.dev' },
      status: JobStatus.PROCESSING,
      priority: JobPriority.NORMAL,
      attemptsMade: 1,
      bullAttemptsStarted: 1,
      claimGeneration: 1,
      claimToken: 'crashed-worker-token-01',
      lockedBy: 'crashed-worker-01',
      startedAt: crashedStartedAt,
      executions: [
        {
          attemptNumber: 1,
          workerId: 'crashed-worker-01',
          status: 'PROCESSING',
          startedAt: crashedStartedAt.toISOString(),
          logs: [
            {
              timestamp: crashedStartedAt.toISOString(),
              level: 'info',
              message: 'Worker crashed-worker-01 started execution (Attempt 1/3)',
            },
          ],
        },
      ],
    });

    const result = await workerManager.processJob({
      id: job.jobId,
      data: { jobId: job.jobId },
      attemptsMade: 0,
      attemptsStarted: 2,
      updateProgress: jest.fn().mockResolvedValue(undefined),
    } as never);

    expect(result).toBeDefined();
    expect(result.recipient).toBe('recover@taskflow.dev');

    const persisted = await JobModel.findOne({ jobId: job.jobId });
    expect(persisted?.status).toBe(JobStatus.COMPLETED);
    expect(persisted?.executions).toHaveLength(2);
    expect(persisted?.executions[0].status).toBe('FAILED');
    expect(persisted?.executions[0].errorDetails?.code).toBe('WORKER_STALLED');
    expect(persisted?.executions[0].completedAt).toBeDefined();
    expect(persisted?.executions[1].status).toBe('COMPLETED');
  });

  it('aborts simulateDelayMs promptly via AbortSignal when cancelled mid-execution', async () => {
    const job = await JobModel.create({
      jobId: 'job_abort_delay_01',
      userId,
      name: 'Abortable Delay Job',
      type: JobType.EMAIL_SIMULATION,
      payload: {
        to: 'cancel@taskflow.dev',
        simulateDelayMs: 5000,
      },
      status: JobStatus.QUEUED,
      priority: JobPriority.NORMAL,
      maxAttempts: 3,
    });

    const processingPromise = workerManager.processJob({
      id: job.jobId,
      data: { jobId: job.jobId },
      attemptsMade: 0,
      attemptsStarted: 1,
      updateProgress: jest.fn().mockResolvedValue(undefined),
    } as never);

    // Wait briefly until the job enters active processing, then cancel cooperatively
    const deadline = Date.now() + 3000;
    while (!workerManager.isJobActive(job.jobId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(workerManager.isJobActive(job.jobId)).toBe(true);

    const cancelled = workerManager.cancelActiveJob(job.jobId, 'M10.3 abort signal test');
    expect(cancelled).toBe(true);

    const outcome = await processingPromise;
    expect(outcome).toEqual(expect.objectContaining({ cancelled: true }));

    const persisted = await JobModel.findOne({ jobId: job.jobId });
    expect(persisted?.status).toBe(JobStatus.CANCELLED);
  });

  it('quarantines a job stuck in PROCESSING to DEAD_LETTER when BullMQ maxStalledCount is exceeded', async () => {
    const job = await JobModel.create({
      jobId: 'job_stall_limit_dlq_01',
      userId,
      name: 'Stall Limit Exhausted Job',
      type: JobType.EMAIL_SIMULATION,
      payload: { to: 'stall@taskflow.dev' },
      status: JobStatus.PROCESSING,
      priority: JobPriority.NORMAL,
      attemptsMade: 2,
      maxAttempts: 3,
      bullAttemptsStarted: 2,
      claimGeneration: 2,
      claimToken: 'active-stall-token-02',
      lockedBy: 'crashed-worker-02',
      startedAt: new Date(Date.now() - 20000),
      executions: [
        {
          attemptNumber: 2,
          workerId: 'crashed-worker-02',
          status: 'PROCESSING',
          startedAt: new Date(Date.now() - 20000).toISOString(),
          logs: [],
        },
      ],
    });

    await workerManager.handleTerminalStallFailure(
      {
        id: job.jobId,
        data: { jobId: job.jobId },
      } as never,
      new Error('job stalled more than allowable limit')
    );

    const persisted = await JobModel.findOne({ jobId: job.jobId });
    expect(persisted?.status).toBe(JobStatus.DEAD_LETTER);
    expect(persisted?.error?.message).toContain('stalled more than allowable limit');
    expect(persisted?.executions[0].status).toBe('FAILED');
  });

  it('does not overwrite COMPLETED jobs if a stale stall-limit callback fires late', async () => {
    const job = await JobModel.create({
      jobId: 'job_stall_terminal_guard_01',
      userId,
      name: 'Terminal Guard Job',
      type: JobType.EMAIL_SIMULATION,
      payload: { to: 'done@taskflow.dev' },
      status: JobStatus.COMPLETED,
      priority: JobPriority.NORMAL,
      attemptsMade: 1,
      maxAttempts: 3,
      bullAttemptsStarted: 1,
      claimGeneration: 1,
      claimToken: 'done-token-01',
      completedAt: new Date(),
      result: { ok: true },
    });

    await workerManager.handleTerminalStallFailure(
      {
        id: job.jobId,
        data: { jobId: job.jobId },
      } as never,
      new Error('job stalled more than allowable limit')
    );

    const persisted = await JobModel.findOne({ jobId: job.jobId });
    expect(persisted?.status).toBe(JobStatus.COMPLETED);
    expect(persisted?.result).toEqual({ ok: true });
  });

  it('fails fast in QueueService.addJob when Redis client is reconnecting instead of hanging', async () => {
    const mockAdd = jest.fn();
    jest.spyOn(queueService, 'getQueue').mockReturnValue({
      client: Promise.resolve({ status: 'reconnecting' }),
      add: mockAdd,
    } as never);

    const job = new JobModel({
      jobId: 'job_redis_offline_fast_fail_01',
      userId,
      name: 'Offline Queue Fail Fast',
      type: JobType.EMAIL_SIMULATION,
      payload: { to: 'offline@taskflow.dev' },
      status: JobStatus.PENDING,
      priority: JobPriority.NORMAL,
    });

    await expect(queueService.addJob(job)).rejects.toThrow(/unavailable/i);
    expect(mockAdd).not.toHaveBeenCalled();
  });

  it('preserves worker-advanced COMPLETED state when a fast worker executes before redriveJob finishes', async () => {
    const job = await JobModel.create({
      jobId: 'job_dlq_fast_worker_redrive_01',
      userId,
      name: 'Fast Worker Redrive Race Job',
      type: JobType.EMAIL_SIMULATION,
      payload: { to: 'redrive-race@taskflow.dev' },
      status: JobStatus.DEAD_LETTER,
      attemptsMade: 3,
      maxAttempts: 3,
      bullAttemptsStarted: 3,
      claimGeneration: 3,
      failedAt: new Date(),
      error: { message: 'Initial failure', failedAt: new Date() },
      executions: [
        {
          attemptNumber: 1,
          workerId: 'old-worker',
          status: 'FAILED',
          startedAt: new Date().toISOString(),
          logs: [],
        },
      ],
    });

    jest.spyOn(queueService, 'addJob').mockImplementation(async (queuedDoc) => {
      await workerManager.processJob({
        id: queuedDoc.jobId,
        data: { jobId: queuedDoc.jobId },
        attemptsMade: 0,
        attemptsStarted: 1,
        updateProgress: jest.fn().mockResolvedValue(undefined),
      } as never);
      return `bull_redriven_${queuedDoc.jobId}`;
    });

    const result = await dlqService.redriveJob(
      job.jobId,
      userId.toString(),
      UserRole.DEVELOPER
    );

    expect(result.status).toBe(JobStatus.COMPLETED);
    expect(result.attemptsMade).toBe(1);
    expect(result.bullJobId).toBe(`bull_redriven_${job.jobId}`);
    expect(result.executions.some((e) => e.workerId === 'dlq-redrive-controller')).toBe(true);
    expect(result.executions.some((e) => e.status === 'COMPLETED')).toBe(true);

    const persisted = await JobModel.findOne({ jobId: job.jobId });
    expect(persisted?.status).toBe(JobStatus.COMPLETED);
    expect(persisted?.attemptsMade).toBe(1);
  });

  it('restores DEAD_LETTER status conditionally when Redis enqueue fails during redrive', async () => {
    const job = await JobModel.create({
      jobId: 'job_dlq_redis_fail_01',
      userId,
      name: 'Redrive Redis Failure Job',
      type: JobType.EMAIL_SIMULATION,
      payload: { to: 'redis-fail@taskflow.dev' },
      status: JobStatus.DEAD_LETTER,
      attemptsMade: 2,
      maxAttempts: 2,
      failedAt: new Date(),
      error: { message: 'Exhausted retries', failedAt: new Date() },
    });

    jest
      .spyOn(queueService, 'addJob')
      .mockRejectedValueOnce(new Error('Redis offline during redrive'));

    await expect(
      dlqService.redriveJob(job.jobId, userId.toString(), UserRole.DEVELOPER)
    ).rejects.toMatchObject({
      statusCode: 503,
      errorCode: 'SERVICE_UNAVAILABLE',
    });

    const persisted = await JobModel.findOne({ jobId: job.jobId });
    expect(persisted?.status).toBe(JobStatus.DEAD_LETTER);
    expect(persisted?.attemptsMade).toBe(2);
    expect(persisted?.error?.message).toContain('Redis offline during redrive');
  });

  it('shuts down HTTP and active Socket.io connections promptly and idempotently on repeated signals', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const ioSrv = new SocketIOServer(server);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;

    const client = ioClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      reconnection: false,
    });
    await new Promise<void>((resolve) => {
      client.on('connect', () => resolve());
    });
    expect(client.connected).toBe(true);

    const closeQueues = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const closeDb = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const closeRedis = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const onExit = jest.fn<(code: number) => void>();

    const shutdown = createGracefulShutdown(server, {
      closeSocketServer: () =>
        new Promise<void>((resolve) => {
          ioSrv.close(() => resolve());
        }),
      closeQueues,
      disconnectDatabase: closeDb,
      disconnectRedis: closeRedis,
      onExit,
      timeoutMs: 3000,
    });

    const disconnectedPromise = new Promise<void>((resolve) => {
      client.on('disconnect', () => resolve());
    });

    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);
    await disconnectedPromise;

    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(0);
    expect(closeQueues).toHaveBeenCalledTimes(1);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(closeRedis).toHaveBeenCalledTimes(1);
    expect(server.listening).toBe(false);
    client.disconnect();
  });

  it('registers workers using lowercase WorkerStatus.HEALTHY ("healthy") contract', async () => {
    expect(WorkerStatus.HEALTHY).toBe('healthy');
    expect(WorkerStatus.DEGRADED).toBe('degraded');
    expect(WorkerStatus.DEAD).toBe('dead');

    const created = await WorkerModel.create({
      workerId: 'worker-status-contract-01',
      hostname: 'container-abc123',
      pid: 101,
      queuesSubscribed: ['default'],
      concurrency: 5,
      status: WorkerStatus.HEALTHY,
    });

    const foundHealthy = await WorkerModel.find({ status: 'healthy' });
    expect(foundHealthy.map((w) => w.workerId)).toContain(created.workerId);
    const foundUppercase = await WorkerModel.find({ status: 'HEALTHY' });
    expect(foundUppercase).toHaveLength(0);
  });
});
