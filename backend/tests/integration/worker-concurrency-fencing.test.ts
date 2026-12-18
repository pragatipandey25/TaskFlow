import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import {
  setupTestDatabase,
  teardownTestDatabase,
  clearTestDatabase,
} from '../helpers/db-test.helper.js';
import { disconnectRedis } from '../../src/config/redis.js';
import { JobModel } from '../../src/models/job.model.js';
import { jobService } from '../../src/modules/jobs/job.service.js';
import { queueService } from '../../src/core/queue/queue.service.js';
import { jobReconciliationService } from '../../src/core/queue/reconciliation.service.js';
import { workerManager } from '../../src/core/worker/worker-manager.js';
import { processorRegistry } from '../../src/core/worker/processor.registry.js';
import { JobPriority, JobStatus, JobType } from '@taskflow/shared';

describe('M10.2 Worker Concurrency, Fast-Worker Dispatch & Claim Fencing', () => {
  const userId = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    await setupTestDatabase();
  });

  afterAll(async () => {
    await teardownTestDatabase();
    await disconnectRedis();
  });

  beforeEach(async () => {
    await clearTestDatabase();
    jest.restoreAllMocks();
  });

  it('does not regress COMPLETED status back to QUEUED when a fast worker finishes before submitJob finalizes', async () => {
    processorRegistry.register('FAST_INLINE_TEST', {
      process: async (_job, updateProgress) => {
        await updateProgress(100, 'Fast completion');
        return { ok: true };
      },
    });

    jest.spyOn(queueService, 'addJob').mockImplementation(async (jobDoc) => {
      await workerManager.processJob({
        id: jobDoc.jobId,
        data: { jobId: jobDoc.jobId },
        attemptsMade: 0,
        attemptsStarted: 1,
        updateProgress: jest.fn().mockResolvedValue(undefined),
      } as never);
      return `bull_fast_${jobDoc.jobId}`;
    });

    const { job } = await jobService.submitJob(userId.toString(), {
      name: 'Fast Worker Race Job',
      type: 'FAST_INLINE_TEST',
      payload: { test: true },
      priority: JobPriority.NORMAL,
      queueName: 'default',
      delayMs: 0,
      maxAttempts: 3,
      backoff: { type: 'exponential', delayMs: 1000 },
      tags: [],
    });

    expect(job.status).toBe(JobStatus.COMPLETED);
    expect(job.bullJobId).toBe(`bull_fast_${job.jobId}`);
    expect(job.executions).toHaveLength(1);
    expect(job.executions[0].status).toBe('COMPLETED');

    const persisted = await JobModel.findOne({ jobId: job.jobId });
    expect(persisted?.status).toBe(JobStatus.COMPLETED);
    expect(persisted?.bullJobId).toBe(`bull_fast_${job.jobId}`);
  });

  it('does not regress COMPLETED status during reconciliation when worker claims job mid-sweep', async () => {
    const twentySecondsAgo = new Date(Date.now() - 20000);
    const pending = await JobModel.create({
      jobId: 'job_reconcile_fast_worker',
      userId,
      name: 'Fast Worker During Reconcile',
      type: JobType.EMAIL_SIMULATION,
      payload: { to: 'fast@taskflow.dev' },
      status: JobStatus.PENDING,
      priority: JobPriority.NORMAL,
      createdAt: twentySecondsAgo,
      updatedAt: twentySecondsAgo,
    });

    jest.spyOn(queueService, 'addJob').mockImplementation(async (jobDoc) => {
      await JobModel.updateOne(
        { _id: jobDoc._id },
        { $set: { status: JobStatus.COMPLETED, completedAt: new Date(), progress: 100 } }
      );
      return 'bull_reconcile_race';
    });

    const summary = await jobReconciliationService.reconcilePendingJobs(10000);
    expect(summary.reconciled).toBe(0);

    const refreshed = await JobModel.findById(pending._id);
    expect(refreshed?.status).toBe(JobStatus.COMPLETED);
    expect(refreshed?.bullJobId).toBe('bull_reconcile_race');
  });

  it('rejects duplicate concurrent delivery for the same BullMQ attempt', async () => {
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      processorRegistry.register('DUPLICATE_DELIVERY_TEST', {
        process: async (_job, updateProgress) => {
          resolve();
          await new Promise<void>((done) => {
            releaseFirst = done;
          });
          await updateProgress(100, 'Finished once');
          return { singleRun: true };
        },
      });
    });

    const job = await JobModel.create({
      jobId: 'job_dup_delivery_01',
      userId,
      name: 'Duplicate Delivery Guard',
      type: 'DUPLICATE_DELIVERY_TEST',
      payload: {},
      status: JobStatus.QUEUED,
      maxAttempts: 3,
    });

    const firstPromise = workerManager.processJob({
      id: job.jobId,
      data: { jobId: job.jobId },
      attemptsMade: 0,
      attemptsStarted: 1,
      updateProgress: jest.fn().mockResolvedValue(undefined),
    } as never);

    await firstEntered;

    const secondResult = await workerManager.processJob({
      id: job.jobId,
      data: { jobId: job.jobId },
      attemptsMade: 0,
      attemptsStarted: 1,
      updateProgress: jest.fn().mockResolvedValue(undefined),
    } as never);

    expect(secondResult).toEqual(expect.objectContaining({ skipped: true }));

    releaseFirst();
    const firstResult = await firstPromise;
    expect(firstResult).toEqual({ singleRun: true });

    const finalDoc = await JobModel.findOne({ jobId: job.jobId });
    expect(finalDoc?.status).toBe(JobStatus.COMPLETED);
    expect(finalDoc?.attemptsMade).toBe(1);
    expect(finalDoc?.executions).toHaveLength(1);
    expect(finalDoc?.claimGeneration).toBe(1);
  });

  it('fences out a stale worker after stalled-job reclaim increments claimGeneration', async () => {
    let resumeStaleWorker!: () => void;
    let attemptCounter = 0;

    const firstWorkerStarted = new Promise<void>((resolve) => {
      processorRegistry.register('STALE_CLAIM_FENCE_TEST', {
        process: async (_job, updateProgress) => {
          attemptCounter += 1;
          const myAttempt = attemptCounter;
          if (myAttempt === 1) {
            resolve();
            await new Promise<void>((done) => {
              resumeStaleWorker = done;
            });
            // Stale worker attempts progress update after worker 2 reclaimed
            await updateProgress(50, 'Stale progress should be fenced');
            return { stale: true };
          }

          await updateProgress(100, 'Reclaimed worker succeeded');
          return { winner: true };
        },
      });
    });

    const job = await JobModel.create({
      jobId: 'job_stale_fencing_01',
      userId,
      name: 'Stale Fencing Test',
      type: 'STALE_CLAIM_FENCE_TEST',
      payload: {},
      status: JobStatus.QUEUED,
      maxAttempts: 3,
    });

    const staleWorkerPromise = workerManager.processJob({
      id: job.jobId,
      data: { jobId: job.jobId },
      attemptsMade: 0,
      attemptsStarted: 1,
      updateProgress: jest.fn().mockResolvedValue(undefined),
    } as never);

    await firstWorkerStarted;

    // BullMQ stalled-job recovery reclaims with incremented attemptsStarted = 2
    const reclaimResult = await workerManager.processJob({
      id: job.jobId,
      data: { jobId: job.jobId },
      attemptsMade: 1,
      attemptsStarted: 2,
      updateProgress: jest.fn().mockResolvedValue(undefined),
    } as never);
    expect(reclaimResult).toEqual({ winner: true });

    // Stale worker wakes up and tries to update progress / complete
    resumeStaleWorker();
    const staleOutcome = await staleWorkerPromise;
    expect(staleOutcome).toEqual(expect.objectContaining({ skipped: true }));

    const persisted = await JobModel.findOne({ jobId: job.jobId });
    expect(persisted?.status).toBe(JobStatus.COMPLETED);
    expect(persisted?.result).toEqual({ winner: true });
    expect(persisted?.claimGeneration).toBe(2);
    expect(persisted?.executions).toHaveLength(2);
    expect(persisted?.executions[1].status).toBe('COMPLETED');
  });
});
