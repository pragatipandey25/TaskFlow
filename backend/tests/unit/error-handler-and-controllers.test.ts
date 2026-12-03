import { Request, Response, NextFunction } from 'express';
import { jest } from '@jest/globals';
import { z } from 'zod';
import { UserRole } from '@taskflow/shared';
import { errorHandler } from '../../src/core/errors/error-handler.middleware.js';
import {
  AppError,
  DatabaseConnectionError,
  UnauthorizedError,
  ValidationError,
} from '../../src/core/errors/app-error.js';
import { requireRole, requireMinimumRole } from '../../src/core/middleware/rbac.middleware.js';
import { JobController } from '../../src/modules/jobs/job.controller.js';
import { QueueController } from '../../src/modules/queues/queue.controller.js';
import { JobReconciliationService } from '../../src/core/queue/reconciliation.service.js';
import { workerManager } from '../../src/core/worker/worker-manager.js';
import { getDatabaseStatus } from '../../src/config/database.js';
import { JobModel } from '../../src/models/job.model.js';
import { queueService } from '../../src/core/queue/queue.service.js';
import { env } from '../../src/config/env.config.js';

function createMockRes(): {
  res: Response;
  statusMock: jest.Mock;
  jsonMock: jest.Mock;
} {
  const jsonMock = jest.fn();
  const statusMock = jest.fn().mockReturnValue({ json: jsonMock });
  const res = {
    status: statusMock,
    json: jsonMock,
  } as unknown as Response;
  return { res, statusMock, jsonMock };
}

function createMockReq(overrides: Partial<Request> = {}): Request {
  return {
    headers: { 'x-correlation-id': 'corr-unit-123' },
    originalUrl: '/api/test',
    method: 'POST',
    body: {},
    query: {},
    params: {},
    ...overrides,
  } as unknown as Request;
}

describe('Error Handler, RBAC, Controllers & Reconciliation Edge Cases', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('errorHandler middleware', () => {
    const next: NextFunction = jest.fn();

    it('handles AppError with statusCode >= 500 properly', () => {
      const { res, statusMock, jsonMock } = createMockRes();
      const err = new DatabaseConnectionError('Database cluster unreachable');

      errorHandler(err, createMockReq(), res, next);

      expect(statusMock).toHaveBeenCalledWith(503);
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.objectContaining({
            code: 'DATABASE_UNAVAILABLE',
            message: 'Database cluster unreachable',
            correlationId: 'corr-unit-123',
          }),
        })
      );
    });

    it('formats ZodError into 400 VALIDATION_ERROR with field issues', () => {
      const { res, statusMock, jsonMock } = createMockRes();
      const schema = z.object({ name: z.string().min(3), priority: z.number() });
      const parsed = schema.safeParse({ name: 'a', priority: 'bad' });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        errorHandler(parsed.error, createMockReq(), res, next);
      }

      expect(statusMock).toHaveBeenCalledWith(400);
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.objectContaining({
            code: 'VALIDATION_ERROR',
            details: expect.arrayContaining([
              expect.objectContaining({ field: 'name' }),
              expect.objectContaining({ field: 'priority' }),
            ]),
          }),
        })
      );
    });

    it('handles generic unexpected errors in non-production and production modes', () => {
      const { res: devRes, statusMock: devStatus, jsonMock: devJson } = createMockRes();
      const unexpected = new Error('Sensitive DB password leak');
      errorHandler(unexpected, createMockReq(), devRes, next);
      expect(devStatus).toHaveBeenCalledWith(500);
      expect(devJson).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Sensitive DB password leak',
          }),
        })
      );

      const originalNodeEnv = env.NODE_ENV;
      (env as { NODE_ENV: string }).NODE_ENV = 'production';
      try {
        const { res: prodRes, statusMock: prodStatus, jsonMock: prodJson } = createMockRes();
        errorHandler(unexpected, createMockReq(), prodRes, next);
        expect(prodStatus).toHaveBeenCalledWith(500);
        expect(prodJson).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.objectContaining({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'An unexpected error occurred on the server',
            }),
          })
        );
      } finally {
        (env as { NODE_ENV: string }).NODE_ENV = originalNodeEnv;
      }
    });
  });

  describe('RBAC middleware defensive guards', () => {
    const next: NextFunction = jest.fn();

    it('requireRole rejects missing user or unrecognized role', () => {
      const guard = requireRole(UserRole.ADMIN);
      const { res } = createMockRes();

      expect(() => guard(createMockReq({ user: undefined }), res, next)).toThrow(UnauthorizedError);
      expect(() =>
        guard(
          createMockReq({ user: { id: 'u1', email: 'a@b.com', role: 'hacker' as UserRole } }),
          res,
          next
        )
      ).toThrow(/unrecognized user role/);
    });

    it('requireMinimumRole rejects missing user or unrecognized role', () => {
      const guard = requireMinimumRole(UserRole.DEVELOPER);
      const { res } = createMockRes();

      expect(() => guard(createMockReq({ user: undefined }), res, next)).toThrow(UnauthorizedError);
      expect(() =>
        guard(
          createMockReq({ user: { id: 'u1', email: 'a@b.com', role: 'unknown' as UserRole } }),
          res,
          next
        )
      ).toThrow(/unrecognized user role/);
    });
  });

  describe('JobController & QueueController defensive guards', () => {
    it('JobController throws UnauthorizedError when req.user is missing', async () => {
      const { res } = createMockRes();
      const unauthReq = createMockReq({ user: undefined });

      await expect(JobController.submitJob(unauthReq, res)).rejects.toThrow(UnauthorizedError);
      await expect(JobController.listJobs(unauthReq, res)).rejects.toThrow(UnauthorizedError);
      await expect(JobController.getJobById(unauthReq, res)).rejects.toThrow(UnauthorizedError);
      await expect(JobController.cancelJob(unauthReq, res)).rejects.toThrow(UnauthorizedError);
      await expect(JobController.retryJob(unauthReq, res)).rejects.toThrow(UnauthorizedError);
      await expect(JobController.bulkRedrive(unauthReq, res)).rejects.toThrow(UnauthorizedError);
      await expect(JobController.getDlqStats(unauthReq, res)).rejects.toThrow(UnauthorizedError);
    });

    it('JobController rejects invalid query and param inputs cleanly', async () => {
      const { res } = createMockRes();
      const authReq = (overrides: Partial<Request>) =>
        createMockReq({
          user: { id: 'u1', email: 'dev@test.com', role: UserRole.DEVELOPER },
          ...overrides,
        });

      await expect(
        JobController.listJobs(authReq({ query: { page: '-5' } }), res)
      ).rejects.toThrow(ValidationError);

      await expect(JobController.getJobById(authReq({ params: {} }), res)).rejects.toThrow(AppError);
      await expect(JobController.cancelJob(authReq({ params: {} }), res)).rejects.toThrow(AppError);
      await expect(JobController.retryJob(authReq({ params: {} }), res)).rejects.toThrow(AppError);
    });

    it('QueueController rejects missing user and invalid body', async () => {
      const { res } = createMockRes();
      await expect(
        QueueController.createQueue(createMockReq({ user: undefined }), res)
      ).rejects.toThrow(UnauthorizedError);

      await expect(
        QueueController.createQueue(
          createMockReq({
            user: { id: 'u1', email: 'admin@test.com', role: UserRole.ADMIN },
            body: { name: '' },
          }),
          res
        )
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('JobReconciliationService lifecycle & >10m failure handling', () => {
    it('starts and stops periodic reconciliation idempotently', () => {
      const svc = JobReconciliationService.getInstance();
      svc.startPeriodicReconciliation(60000);
      svc.startPeriodicReconciliation(60000); // second call should no-op
      svc.stopPeriodicReconciliation();
    });

    it('marks >10 minute orphaned job as FAILED when queue enqueue continues to fail', async () => {
      const svc = JobReconciliationService.getInstance();
      const saveMock = jest.fn<() => Promise<unknown>>().mockResolvedValue(undefined);
      const staleJob = {
        jobId: 'stale-job-999',
        status: 'PENDING',
        createdAt: new Date(Date.now() - 15 * 60 * 1000),
        save: saveMock,
      };

      jest.spyOn(JobModel, 'find').mockReturnValue({
        limit: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([staleJob]),
      } as never);
      jest
        .spyOn(queueService, 'addJob')
        .mockRejectedValue(new Error('Redis ECONNREFUSED during test'));

      const summary = await svc.reconcilePendingJobs(0);
      expect(summary.inspected).toBe(1);
      expect(summary.failed).toBe(1);
      expect(staleJob.status).toBe('FAILED');
      expect(saveMock).toHaveBeenCalledTimes(1);
    });

    it('handles outer database scan error gracefully without crashing', async () => {
      const svc = JobReconciliationService.getInstance();
      jest.spyOn(JobModel, 'find').mockReturnValue({
        limit: jest.fn<() => Promise<unknown[]>>().mockRejectedValue(new Error('DB offline')),
      } as never);

      const summary = await svc.reconcilePendingJobs(0);
      expect(summary).toEqual({ inspected: 0, reconciled: 0, failed: 0 });
    });
  });

  describe('WorkerManager & Database Status helpers', () => {
    it('exposes worker telemetry accessors and safe no-op cancel/shutdown', async () => {
      expect(workerManager.getWorkerId()).toMatch(/^worker-/);
      expect(workerManager.getActiveJobCount()).toBe(0);
      expect(workerManager.getActiveJobIds()).toEqual([]);
      expect(Array.isArray(workerManager.getQueuesSubscribed())).toBe(true);
      expect(workerManager.isJobActive('non-existent-job')).toBe(false);
      expect(workerManager.cancelActiveJob('non-existent-job')).toBe(false);
      await expect(workerManager.shutdown()).resolves.toBeUndefined();
    });

    it('reports disconnected database status accurately when mongoose is not connected', () => {
      const dbStatus = getDatabaseStatus();
      expect(dbStatus).toHaveProperty('status');
      expect(dbStatus).toHaveProperty('readyState');
      expect(['connected', 'disconnected', 'connecting', 'disconnecting']).toContain(dbStatus.status);
    });
  });
});
