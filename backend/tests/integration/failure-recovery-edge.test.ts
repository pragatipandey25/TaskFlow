import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import {
  setupTestDatabase,
  teardownTestDatabase,
  clearTestDatabase,
} from '../helpers/db-test.helper.js';
import { disconnectRedis } from '../../src/config/redis.js';
import { JobModel } from '../../src/models/job.model.js';
import { queueService } from '../../src/core/queue/queue.service.js';
import { workerManager } from '../../src/core/worker/worker-manager.js';
import { registerDefaultProcessors } from '../../src/core/worker/register-processors.js';
import { JobPriority, JobStatus, JobType } from '@taskflow/shared';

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
});
