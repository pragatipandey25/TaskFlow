import { jest } from '@jest/globals';
import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../../src/app.js';
import { UserModel } from '../../src/models/user.model.js';
import { JobModel } from '../../src/models/job.model.js';
import { jobService } from '../../src/modules/jobs/job.service.js';
import { jobReconciliationService } from '../../src/core/queue/reconciliation.service.js';
import { queueService } from '../../src/core/queue/queue.service.js';
import {
  setupTestDatabase,
  clearTestDatabase,
  teardownTestDatabase,
} from '../helpers/db-test.helper.js';
import { JobStatus, JobPriority, UserRole } from '@taskflow/shared';

describe('Phase 4: Distributed System Reliability & Failure Recovery Tests', () => {
  const app = createApp();
  let devUserId: string;
  let devToken: string;

  beforeAll(async () => {
    await setupTestDatabase();
    await JobModel.createIndexes();
  });

  afterAll(async () => {
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
    const userRes = await request(app).post('/api/auth/register').send({
      name: 'Reliability Engineer',
      email: 'reliability@taskflow.dev',
      password: 'Password123!Secure',
      role: 'developer',
    });
    devUserId = userRes.body.data.user.id;
    devToken = userRes.body.data.tokens.accessToken;
  });

  describe('1. Concurrency & Idempotency Key Exclusivity', () => {
    it('should guarantee zero duplicate jobs when 10 concurrent requests submit the same idempotency key', async () => {
      const idempotencyKey = `concurrency_key_${Date.now()}`;
      const payload = {
        name: 'Concurrent Payment Report',
        type: 'PAYMENT_PROCESS',
        payload: { amount: 100 },
        idempotencyKey,
      };

      // Launch 10 simultaneous requests
      const promises = Array.from({ length: 10 }).map(() =>
        request(app)
          .post('/api/jobs')
          .set('Authorization', `Bearer ${devToken}`)
          .send(payload)
      );

      const results = await Promise.all(promises);

      // Verify all 10 requests returned 200/201 HTTP status
      results.forEach((res) => {
        expect([200, 201]).toContain(res.status);
        expect(res.body.success).toBe(true);
      });

      // Verify all responses returned the exact same jobId
      const firstJobId = results[0].body.data.jobId;
      results.forEach((res) => {
        expect(res.body.data.jobId).toBe(firstJobId);
      });

      // Assert MongoDB contains exactly 1 document for this idempotency key
      const countInDb = await JobModel.countDocuments({
        idempotencyKey,
        userId: new mongoose.Types.ObjectId(devUserId),
      });
      expect(countInDb).toBe(1);
    });
  });

  describe('2. Redis Outage & Dual-Write Outbox Reconciliation', () => {
    it('should safely persist PENDING job during Redis outage and reconcile when Redis recovers', async () => {
      // 1. Force queueService.addJob to simulate Redis failure
      const addJobSpy = jest
        .spyOn(queueService, 'addJob')
        .mockRejectedValueOnce(new Error('ECONNREFUSED: Redis instance offline'));

      const submitRes = await request(app)
        .post('/api/jobs')
        .set('Authorization', `Bearer ${devToken}`)
        .send({
          name: 'Redis Outage Survivor',
          type: 'SURVIVOR_TASK',
          payload: { critical: true },
        });

      // In dual-write transactional outbox pattern, the API persists record to MongoDB and returns created job
      expect(submitRes.status).toBe(201);
      const jobId = submitRes.body.data.jobId;

      // 2. Verify MongoDB state is preserved as PENDING with error diagnostics
      const pendingJob = await JobModel.findOne({ jobId });
      expect(pendingJob).toBeDefined();
      expect(pendingJob?.status).toBe(JobStatus.PENDING);
      expect(pendingJob?.error?.message).toContain('Redis temporarily unavailable');

      // 3. Redis recovers: restore queueService.addJob
      addJobSpy.mockRestore();
      jest.spyOn(queueService, 'addJob').mockResolvedValueOnce('bull_reconciled_1');

      // 4. Trigger reconciliation sweeper
      const sweepResults = await jobReconciliationService.reconcilePendingJobs(0); // 0ms threshold for immediate pickup

      expect(sweepResults.reconciled).toBeGreaterThanOrEqual(1);

      // 5. Verify MongoDB status transitioned to QUEUED and bullJobId populated
      const reconciledJob = await JobModel.findOne({ jobId });
      expect(reconciledJob?.status).toBe(JobStatus.QUEUED);
      expect(reconciledJob?.bullJobId).toBe('bull_reconciled_1');

      // 6. Idempotent check: Running reconciliation again should find 0 undispatched jobs
      const secondSweep = await jobReconciliationService.reconcilePendingJobs(0);
      expect(secondSweep.reconciled).toBe(0);
    });
  });

  describe('3. Database Inconsistency & Unbounded Result Protection', () => {
    it('should paginate efficiently and bound result sets under large volumes', async () => {
      // Seed 25 jobs
      const seedJobs = Array.from({ length: 25 }).map((_, i) => ({
        jobId: `seed_job_${i}`,
        userId: new mongoose.Types.ObjectId(devUserId),
        name: `Batch Job ${i}`,
        type: 'DATA_PROCESSING',
        payload: { index: i },
        status: JobStatus.COMPLETED,
        priority: JobPriority.NORMAL,
        createdAt: new Date(Date.now() - i * 1000),
      }));

      await JobModel.insertMany(seedJobs);

      // Query with limit 10
      const page1Res = await request(app)
        .get('/api/jobs?page=1&limit=10')
        .set('Authorization', `Bearer ${devToken}`);

      expect(page1Res.status).toBe(200);
      expect(page1Res.body.data).toHaveLength(10);
      expect(page1Res.body.pagination.totalItems).toBe(25);
      expect(page1Res.body.pagination.totalPages).toBe(3);
      expect(page1Res.body.pagination.currentPage).toBe(1);

      // Page 3 has 5 items
      const page3Res = await request(app)
        .get('/api/jobs?page=3&limit=10')
        .set('Authorization', `Bearer ${devToken}`);

      expect(page3Res.status).toBe(200);
      expect(page3Res.body.data).toHaveLength(5);
    });
  });
});
